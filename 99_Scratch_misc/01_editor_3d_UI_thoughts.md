# 3D Editor Thoughts
#### 10/9/2026

I'm considering constructing my own 3d editor to better facilitate specing out the robot.  I'm still struggilng with a method to assemble/specify the robotic assembly without painfully slow 3d CAD, drawwing, manual yaml file markup. 

It would have to run in the web browser, using either three.js 



## Basic Needs
1. Place Shapes (prims: box, sphere, cylinder, elipse, capsule).
    - Specify raw xyz location
    - specify location in relation to another shape.
    - Speciy weight or density of the object.  
2. Place a Point of interest on the prim
3. Change XYZ scale, and XYZ rotation.
4. Group Prims into links
5. Specify joints between links.
6. Specify ropes/tendos with their mounting points.  


## Output 
1. The assembly yaml file.  