"""
Run settings shared by every robot sim, control center and the checker.

Nothing robot-specific lives here -- the robot (shapes, joints, density, limits, motor gains,
passive springs, stand pose) is entirely described by its YAML file.
"""

# --- simulation timing ---------------------------------------------------------------
FPS = 60                   # rendered frames per second == control rate (one state out / one command in per frame)
SUBSTEPS = 8               # physics steps per frame (must be even, see m05_robot_sim)
SPAWN_CLEARANCE = 0.005    # m, lowest point of the robot above the ground at spawn / reset

# MuJoCo-Warp buffer sizes: contacts / constraint rows. Raise if the sim prints
# "Number of Newton contacts (...) exceeded MJWarp limit".
NCONMAX = 384
NJMAX = 1024

# --- communication (ZeroMQ over localhost) -------------------------------------------
STATE_ADDR = "tcp://127.0.0.1:5555"     # sim PUBlishes state      -> control center SUBscribes
COMMAND_ADDR = "tcp://127.0.0.1:5556"   # control center PUSHes    -> sim PULLs commands
COMMAND_TIMEOUT = 0.5      # s without a command -> sim falls back to holding the stand pose

# --- control center ------------------------------------------------------------------
FALLEN_FRACTION = 0.6      # torso COM below this fraction of its stand height = fallen -> reset
