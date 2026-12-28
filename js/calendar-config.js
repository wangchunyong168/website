// 同步后端地址（函数计算 HTTP 触发器，末尾不带斜杠）。
// 留空 = 仅本地模式，数据只保存在当前浏览器。部署方法见 backend/README.md
// 本地联调时可临时改为 'http://localhost:8766'（node backend/local-ots.js serve），提交前改回线上地址
window.G4CAL_API = 'https://gcal-api-ytxsekmigd.ap-northeast-1.fcapp.run';
