# Simple Biped Sim
#### 10/9/2026

The purpose of this project is to continue learning and developing my skills in the newton simulation engine running on my RTX 5090 windows PC.  This can be considered a hobbyist level project, and should prioritize readability and simplicity in the code over production grade best practices.  

This specific project will be simulation only, no real world twin.  

The goal is to get my feet wet with a neural network training pipeline for robotics control.  The robot in this project will have "Magic Motors" (the ability to apply torque on any joint), with no consideration for motor mass or placement.  

The conda environment used by this project is e01_newton312, it's on this local machine.  


I hope to learn and discover good answers to these questions:

1. What output should my neural network have?
    - per frame torque targets for each joint, making 1 inference every frame?
    - time sequences for each motor to execute (i.e. knee apply 5 Nm of torque for 3 seconds)
2. How to best track training progress.
    - Can I make a live 3d scene with hundereds of copies of the robot?
    - What data should I write to disk and how often?




