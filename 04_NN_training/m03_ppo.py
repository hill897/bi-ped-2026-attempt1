"""
The neural network and the learning algorithm (PPO, Proximal Policy Optimization).

    observation (42) -> ObsNormalizer -> actor  MLP 256-128-128 -> action mean (10)  + learned noise std
                                      -> critic MLP 256-128-128 -> value (1): "how much reward from here on"

Training repeats:
    1. rollout: every robot acts for steps_per_env steps (24 x 4096 = 98k samples), sampling
       actions from a Gaussian around the actor's output (that randomness is the exploration)
    2. advantages: for each sample, "was this action better or worse than the critic expected?"
       (GAE: rewards + discounted critic estimates of the future)
    3. update: a few passes of gradient descent that push up the probability of better-than-expected
       actions -- but clipped, so one update can't change the policy too much (the "proximal" part)

See d01_neural_network_design.md for the reasoning behind every choice here.
"""
import math

import torch
import torch.nn as nn


def mlp(sizes):
    """Fully connected layers with ELU activations between them (none after the last)."""
    layers = []
    for n_in, n_out in zip(sizes[:-1], sizes[1:]):
        layers += [nn.Linear(n_in, n_out), nn.ELU()]
    return nn.Sequential(*layers[:-1])


class ObsNormalizer(nn.Module):
    """Running mean / std of every observation, so each network input is roughly mean 0, std 1
    (joint speeds of +-20 rad/s and a gravity vector of +-1 then matter equally). Saved with the
    weights; frozen at play time."""

    def __init__(self, size, clip=5.0):
        super().__init__()
        self.clip = clip
        self.register_buffer("mean", torch.zeros(size))
        self.register_buffer("var", torch.ones(size))
        self.register_buffer("count", torch.tensor(1e-4))

    @torch.no_grad()
    def update(self, x):
        n = x.shape[0]
        batch_mean, batch_var = x.mean(0), x.var(0, unbiased=False)
        delta, total = batch_mean - self.mean, self.count + n
        self.mean += delta * n / total
        self.var.copy_((self.var * self.count + batch_var * n + delta ** 2 * self.count * n / total) / total)
        self.count.fill_(total)

    def forward(self, x):
        return ((x - self.mean) / torch.sqrt(self.var + 1e-8)).clamp(-self.clip, self.clip)


class ActorCritic(nn.Module):
    def __init__(self, num_obs, num_actions, cfg):
        super().__init__()
        self.obs_norm = ObsNormalizer(num_obs)
        self.actor = mlp([num_obs, *cfg.actor_hidden, num_actions])
        self.critic = mlp([num_obs, *cfg.critic_hidden, 1])
        # exploration noise: one learned std per joint, independent of the observation
        self.log_std = nn.Parameter(torch.full((num_actions,), math.log(cfg.init_noise_std)))

    def distribution(self, obs_n):
        mean = self.actor(obs_n)
        return torch.distributions.Normal(mean, self.log_std.exp().expand_as(mean))

    @torch.no_grad()
    def act(self, obs):
        """Training-time action: normalize (and learn the normalization), then SAMPLE.
        Returns everything the rollout buffer needs."""
        self.obs_norm.update(obs)
        obs_n = self.obs_norm(obs)
        dist = self.distribution(obs_n)
        actions = dist.sample()
        return dict(obs=obs_n, actions=actions, log_probs=dist.log_prob(actions).sum(-1),
                    values=self.critic(obs_n).squeeze(-1), mu=dist.mean, sigma=dist.stddev)

    @torch.no_grad()
    def value(self, obs):
        return self.critic(self.obs_norm(obs)).squeeze(-1)

    @torch.no_grad()
    def act_inference(self, obs):
        """Play-time action: the mean, no randomness."""
        return self.actor(self.obs_norm(obs))

    def evaluate(self, obs_n, actions):
        """Re-score stored actions under the CURRENT weights (with gradients, for the update)."""
        dist = self.distribution(obs_n)
        return dist.log_prob(actions).sum(-1), dist.entropy().sum(-1), self.critic(obs_n).squeeze(-1), dist


class RolloutBuffer:
    """One iteration of experience: [step, robot, ...] tensors on the GPU."""

    def __init__(self, steps, num_envs, num_obs, num_actions, device):
        z = lambda *shape: torch.zeros(steps, num_envs, *shape, device=device)  # noqa: E731
        self.obs, self.actions = z(num_obs), z(num_actions)
        self.log_probs, self.values, self.rewards, self.dones = z(), z(), z(), z()
        self.mu, self.sigma = z(num_actions), z(num_actions)
        self.returns, self.advantages = z(), z()
        self.steps, self.t = steps, 0

    def add(self, sample, rewards, dones):
        for k in ("obs", "actions", "log_probs", "values", "mu", "sigma"):
            getattr(self, k)[self.t] = sample[k]
        self.rewards[self.t], self.dones[self.t] = rewards, dones.float()
        self.t += 1

    def compute_returns(self, last_values, gamma, lam):
        """GAE: advantage = how much better things went than the critic predicted, blending
        1-step to many-step look-aheads (lam). An episode end (done) cuts the look-ahead."""
        advantage = 0
        for t in reversed(range(self.steps)):
            next_values = last_values if t == self.steps - 1 else self.values[t + 1]
            not_done = 1.0 - self.dones[t]
            delta = self.rewards[t] + not_done * gamma * next_values - self.values[t]
            advantage = delta + not_done * gamma * lam * advantage
            self.returns[t] = advantage + self.values[t]
        self.advantages = self.returns - self.values
        self.advantages = (self.advantages - self.advantages.mean()) / (self.advantages.std() + 1e-8)
        self.t = 0

    def mini_batches(self, num_mini_batches, epochs):
        flat = {k: getattr(self, k).flatten(0, 1) for k in
                ("obs", "actions", "log_probs", "values", "mu", "sigma", "returns", "advantages")}
        n = flat["obs"].shape[0]
        size = n // num_mini_batches
        for _ in range(epochs):
            order = torch.randperm(n, device=flat["obs"].device)
            for i in range(num_mini_batches):
                idx = order[i * size:(i + 1) * size]
                yield {k: v[idx] for k, v in flat.items()}


class PPO:
    def __init__(self, policy, cfg):
        self.policy, self.cfg = policy, cfg
        self.lr = cfg.learning_rate
        self.optimizer = torch.optim.Adam(policy.parameters(), lr=self.lr)

    def update(self, buffer):
        cfg = self.cfg
        totals = dict(value_loss=0.0, surrogate_loss=0.0, entropy=0.0, kl=0.0)
        n = 0
        for b in buffer.mini_batches(cfg.mini_batches, cfg.learning_epochs):
            log_probs, entropy, values, dist = self.policy.evaluate(b["obs"], b["actions"])

            # Adaptive learning rate: measure how far this batch's policy moved from the one that
            # collected the data (KL divergence of the two Gaussians); speed up / slow down to
            # keep that near desired_kl.
            with torch.no_grad():
                mu, sigma = dist.mean, dist.stddev
                kl = (torch.log(sigma / b["sigma"]) + (b["sigma"] ** 2 + (b["mu"] - mu) ** 2) / (2 * sigma ** 2)
                      - 0.5).sum(-1).mean()
                if kl > 2.0 * cfg.desired_kl:
                    self.lr = max(1e-5, self.lr / 1.5)
                elif 0.0 < kl < 0.5 * cfg.desired_kl:
                    self.lr = min(1e-2, self.lr * 1.5)
                for group in self.optimizer.param_groups:
                    group["lr"] = self.lr

            # Clipped surrogate: favor actions with positive advantage, but ignore any gain from
            # moving an action's probability more than clip_param (20%) away from the old policy.
            ratio = torch.exp(log_probs - b["log_probs"])
            surrogate = -b["advantages"] * ratio
            surrogate_clipped = -b["advantages"] * ratio.clamp(1 - cfg.clip_param, 1 + cfg.clip_param)
            surrogate_loss = torch.max(surrogate, surrogate_clipped).mean()

            # Critic: regress toward the observed returns (also clipped, same idea).
            values_clipped = b["values"] + (values - b["values"]).clamp(-cfg.clip_param, cfg.clip_param)
            value_loss = torch.max((values - b["returns"]) ** 2, (values_clipped - b["returns"]) ** 2).mean()

            loss = surrogate_loss + cfg.value_loss_coef * value_loss - cfg.entropy_coef * entropy.mean()
            self.optimizer.zero_grad()
            loss.backward()
            nn.utils.clip_grad_norm_(self.policy.parameters(), cfg.max_grad_norm)
            self.optimizer.step()

            totals["value_loss"] += value_loss.item()
            totals["surrogate_loss"] += surrogate_loss.item()
            totals["entropy"] += entropy.mean().item()
            totals["kl"] += kl.item()
            n += 1
        out = {k: v / n for k, v in totals.items()}
        out["lr"] = self.lr
        out["noise_std"] = self.policy.log_std.exp().mean().item()
        return out
