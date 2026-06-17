# L1 Playbook · export（制造导出/打包）

> domain: export

## ✅ 导出用最短已验证调用
`getGerberFile(prefix)`、`getPickAndPlaceFile(prefix,'csv')`、`getNetlistFile(prefix)` 已验证导出有效文件；加单位/格式枚举/options 的长调用可能返回空/undefined。导出失败写进 manifest，不阻塞整包。confidence 0.85
tags: gerber, cpl, netlist

## ✅ 打包用 UTF-8 安全打包器
macOS 命令行 `zip` 会损坏中央目录里的中文文件名。用 Python `zipfile` 或其它 UTF-8 安全打包器；关键 README/清单可加 ASCII 别名，便于 Windows/JLC 上传环境打开。confidence 0.85
tags: zip, encoding, i18n

## ✅ 丝印 logo 从光栅图转干净黑白掩膜再转多边形
先把用户图转干净黑底白图（避免背景被描），再 `eda.pcb_MathPolygon.convertImageToComplexPolygon(blob,w,h,tolerance,simplification,smoothing,despeckling,true,false)`，用 `eda.pcb_PrimitiveImage.create(...)` 放丝印层。公司名另留文字字符串兜底并核对拼写。confidence 0.7
tags: silk, logo, image
