"""
Build test 1: load an assembly written by the prim editor and drop it into a Newton scene.

    00_Build_Files/test_prim_editor_builtd.yaml  ->  m01_assembly_loader  ->  Newton + OpenGL viewer

Run (from anywhere):
    C:/Users/casey/miniconda3/envs/e01_newton312/python.exe 99_Scratch_misc/f01_build_test1.py

Viewer controls:
    right-click + drag ... grab a body and pull it (mouse picking)
    left-drag ............ orbit the camera        WASD / QE ... fly the camera
    scroll ............... zoom                    space ....... pause / resume
"""

import sys
from pathlib import Path

import warp as wp
import newton

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "02_Python_Files"))
from m01_assembly_loader import load_assembly  # noqa: E402

YAML = ROOT / "00_Build_Files" / "test_prim_editor_builtd.yaml"


def build():
    """Assembly YAML -> finalized Newton model. Returns (model, built ids)."""
    asm = load_assembly(YAML)
    builder = newton.ModelBuilder()
    built = asm.build(builder)  # bodies, shapes, joints, articulations, ground plane
    return builder.finalize(), built


def make_sim(model):
    """Solver, double-buffered state, control and contact buffers."""
    # use_mujoco_contacts=False -> Newton does collision detection (model.collide below),
    # same as the teeter-totter sim.
    solver = newton.solvers.SolverMuJoCo(model, use_mujoco_contacts=False, njmax=256, nconmax=128)
    return solver, model.state(), model.state(), model.control(), model.contacts()


if __name__ == "__main__":
    model, built = build()
    solver, state_0, state_1, control, contacts = make_sim(model)
    print(f"{YAML.name}: bodies {built.body}, joints {built.joint}")

    viewer = newton.viewer.ViewerGL()
    viewer.set_model(model)
    viewer.picking_enabled = True  # right-click + drag pulls bodies (on by default; set here to be explicit)
    viewer.set_camera(pos=wp.vec3(0.0, -1.6, 0.6), pitch=-10.0, yaw=90.0)  # meters / degrees, front view
    viewer.camera.fov = 45.0

    fps = 60
    substeps = 8                  # physics steps per rendered frame
    frame_dt = 1.0 / fps          # seconds per rendered frame
    sim_dt = frame_dt / substeps  # seconds per physics step
    sim_time = 0.0
    reset_requested = False       # set by the UI button, handled at the top of the next frame

    def panel(imgui):  # small window just right of the viewer's left panel
        global reset_requested
        imgui.set_next_window_pos(imgui.ImVec2(320, 10), imgui.Cond_.first_use_ever)
        if imgui.begin("Build test 1", flags=imgui.WindowFlags_.always_auto_resize.value):
            if imgui.button("reset simulation"):
                reset_requested = True
            imgui.text(f"t = {sim_time:6.2f} s")
            imgui.text("right-click + drag: pull a body")
        imgui.end()

    viewer.register_ui_callback(panel, "free")

    while viewer.is_running():
        if reset_requested:  # back to the spawn pose
            reset_requested = False
            start = model.state()
            state_0.assign(start)
            state_1.assign(start)
            sim_time = 0.0

        if not viewer.is_paused():
            for _ in range(substeps):
                state_0.clear_forces()
                viewer.apply_forces(state_0)  # mouse picking
                model.collide(state_0, contacts)
                solver.step(state_0, state_1, control, contacts, sim_dt)  # reads state_0, writes state_1
                state_0, state_1 = state_1, state_0
            sim_time += frame_dt

        viewer.begin_frame(sim_time)
        viewer.log_state(state_0)
        viewer.end_frame()

    viewer.close()
