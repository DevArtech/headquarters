# Blender

Blender runs on Windows and is reached from WSL. It works only on `hq-local`, not on other outposts.

```bash
scripts/blender-run.sh <job-name> <script.py> [args...]
```

Run it from the repo root. Each run gets a new folder under `C:\Users\operator\Documents\HQ-Blender` (`/mnt/c/Users/operator/Documents/HQ-Blender` in WSL), holding `job.py`, `job.log` and whatever the script saves. The script's own arguments follow `--` in `sys.argv`. The default time limit is 600 seconds; set `BLENDER_TIMEOUT` for longer. Exit codes: 0 ok, 1 script failed, 2 bad usage or setup, 124 timed out.

A dispatched task needs `allowedTools: ["Bash(scripts/blender-run.sh:*)"]`, and an instruction to read this file.

## Writing the script

Write it to a temporary file outside the repo. Blender starts with factory settings and its default scene, so clear that first. Save beside the script:

```python
import bpy, os
out = os.path.dirname(os.path.abspath(__file__))
bpy.ops.wm.read_factory_settings(use_empty=True)
# ...build the scene, set a camera and light...
s = bpy.context.scene
s.render.engine = "CYCLES"
s.cycles.samples = 32
s.render.resolution_x, s.render.resolution_y = 640, 480
s.render.filepath = os.path.join(out, "front.png")
bpy.ops.render.render(write_still=True)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out, "model.blend"))
bpy.ops.export_scene.gltf(filepath=os.path.join(out, "model.glb"))
```

## Working method

- Look at the result. Render from at least two angles and open the PNGs; a script running without errors doesn't mean the model looks right.
- Always save the `.blend`, and export what was asked for. Enable an exporter add-on first if the format needs it, and check in `job.log` that it worked.
- Each run starts empty. To change a model, rerun the full script, or open an earlier `.blend` with `bpy.ops.wm.open_mainfile`.
- For 3D printing, build in real units, and check the mesh is manifold before calling it printable.
- Blender updates through Steam, so its API can change. The wrapper prints the version; check the docs for that version if an operator fails.
- Scripted modelling suits mechanical parts, architecture and procedural shapes. Say so plainly if a request calls for organic sculpting and the result falls short.
