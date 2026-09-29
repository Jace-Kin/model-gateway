'use strict';

// 管理台已拆分为 public/assets 下的同源静态资源。
// 保留此兼容入口，让旧测试发现规则继续加载完整资源契约。
require('./test-admin-assets.js');
