# `@tnega/computer-image`

窗口截图的像素处理，无原生依赖：读写 PNG（`decodePng` / `encodePng`）、两帧之间变了的框（`changedBox`）、裁剪（`crop`）、在图上画元素编号（`drawMarks`，set-of-marks）。

读不了的图（JPEG、隔行、1/2/4 位 PNG、损坏的文件）返回 `undefined`，调用方原样发送原图：省不下 token，但不会丢图。`@tnega/tool-computer` 用它把动作后的截图裁成变化区域，以及在截图上标出 `[N]`。
