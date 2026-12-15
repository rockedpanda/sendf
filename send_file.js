#!/usr/bin/env node
'use strict';

/**
 * send_file - 命令行文件传输小工具
 *
 * 用法:
 *   sendf <文件完整路径> [--port 端口号] [--number=四位数字]
 *   (或 node send_file.js ...)
 *
 * 启动后生成一个形如 http://192.168.1.2:9009/1387 的临时 URL:
 *   GET  该 URL  -> 下载文件(响应头携带原始文件名)
 *   PUT  该 URL  -> 上传并覆盖该文件
 * 上传或下载成功后程序自动退出; 除指定的四位数字路径外一律返回 404。
 * 四位数字默认随机生成, 也可通过 --number=1387 指定。
 *
 * 仅依赖 Node.js 内置模块, 兼容 Node.js v12+。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

// ---------- 命令行参数解析 ----------

function printUsageAndExit(code) {
  console.log('用法: sendf <文件完整路径> [--port 端口号] [--number=四位数字]');
  console.log('示例: sendf /tmp/data.zip --port 9009 --number=1387');
  process.exit(code);
}

function parseArgs(argv) {
  const opts = { filePath: null, port: 9009, number: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      printUsageAndExit(0);
    } else if (arg === '--port') {
      opts.port = parseInt(argv[++i], 10);
    } else if (arg.indexOf('--port=') === 0) {
      opts.port = parseInt(arg.slice(7), 10);
    } else if (arg === '--number') {
      opts.number = argv[++i];
    } else if (arg.indexOf('--number=') === 0) {
      opts.number = arg.slice(9);
    } else if (arg.charAt(0) === '-') {
      console.error('未知参数: ' + arg);
      printUsageAndExit(1);
    } else if (opts.filePath === null) {
      opts.filePath = arg;
    } else {
      console.error('多余的参数: ' + arg);
      printUsageAndExit(1);
    }
  }
  if (!opts.filePath) {
    console.error('错误: 必须指定文件的完整路径');
    printUsageAndExit(1);
  }
  if (isNaN(opts.port) || opts.port < 1 || opts.port > 65535) {
    console.error('错误: 无效的端口号');
    process.exit(1);
  }
  if (opts.number !== null && !/^\d{4}$/.test(opts.number)) {
    console.error('错误: --number 必须为四位数字, 如 --number=1387');
    process.exit(1);
  }
  opts.filePath = path.resolve(opts.filePath);
  return opts;
}

// ---------- 工具函数 ----------

// 取本机第一个非回环 IPv4 地址, 找不到则退回 127.0.0.1
function getLocalIP() {
  const interfaces = os.networkInterfaces();
  const names = Object.keys(interfaces);
  for (let i = 0; i < names.length; i++) {
    const list = interfaces[names[i]] || [];
    for (let j = 0; j < list.length; j++) {
      const item = list[j];
      if (item.family === 'IPv4' && !item.internal) {
        return item.address;
      }
    }
  }
  return '127.0.0.1';
}

// 生成 1000-9999 的四位随机数路径
function randomCode() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

// 构造携带完整原始文件名的 Content-Disposition 头(兼容中文文件名)
function contentDisposition(fileName) {
  const asciiName = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return "attachment; filename=\"" + asciiName + "\"; filename*=UTF-8''" +
    encodeURIComponent(fileName);
}

function send404(res) {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404 Not Found\n');
}

// ---------- 主逻辑 ----------

const opts = parseArgs(process.argv.slice(2));
const filePath = opts.filePath;
const fileName = path.basename(filePath);
const code = opts.number !== null ? opts.number : randomCode();
const urlPath = '/' + code;
let done = false; // 防止重复退出
let uploading = false; // 同一时刻仅允许一个 PUT 上传

// 文件当前不存在时允许先启动, 等待 PUT 上传创建; GET 则返回 404
if (!fs.existsSync(filePath)) {
  console.log('提示: 文件暂不存在, GET 下载将返回 404, 可先通过 PUT 上传创建: ' + filePath);
}

// res 的 finish 仅表示数据写入了内核发送缓冲区, 并不代表客户端已收到。
// 立即退出会丢弃未发完的数据并触发 TCP RST(客户端报 Connection reset by peer),
// 因此等待 TCP 连接完全关闭(客户端收完数据并挥手)后再退出。
function exitAfterClosed(res, message) {
  if (done) return;
  done = true;
  console.log(message);
  const socket = res.socket;
  if (!socket || socket.destroyed) {
    process.exit(0);
  }
  // 兜底: 客户端长时间不关闭连接时强制退出, 避免进程挂死
  const timer = setTimeout(function () { process.exit(0); }, 15000);
  socket.on('close', function () {
    clearTimeout(timer);
    process.exit(0);
  });
}

function handleGet(req, res) {
  fs.stat(filePath, function (err, stat) {
    if (err || !stat.isFile()) {
      send404(res);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': contentDisposition(fileName),
      // 禁用 keep-alive: 数据全部写入内核后由 Node 结束连接(发 FIN),
      // 配合 exitAfterClosed 等待客户端确认收完并关闭
      'Connection': 'close'
    });
    const rs = fs.createReadStream(filePath);
    let finished = false;
    rs.on('error', function (e) {
      console.error('读取文件失败: ' + e.message);
      res.destroy();
    });
    // 客户端中断下载时不退出, 继续等待下一次请求
    res.on('close', function () {
      if (!finished) rs.destroy();
    });
    res.on('finish', function () {
      finished = true;
      exitAfterClosed(res, '下载完成, 程序退出。');
    });
    rs.pipe(res);
  });
}

function handlePut(req, res) {
  // 不支持并发上传: 已有上传进行中时, 后续请求直接 403 拦截
  if (uploading) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden: another upload is in progress\n');
    return;
  }
  uploading = true;

  // 先写入同目录临时文件, 完整成功后再 rename 覆盖目标文件,
  // 避免中断/失败时留下写了一半的目标文件
  const tmpPath = filePath + '.tmp-' + Math.floor(Math.random() * 1e9);
  const ws = fs.createWriteStream(tmpPath);
  let failed = false;
  let cleaned = false;

  function cleanupTmp() {
    if (cleaned) return;
    cleaned = true;
    fs.unlink(tmpPath, function () {}); // 临时文件可能尚未创建, 忽略删除错误
  }

  function releaseLock() {
    uploading = false;
  }

  ws.on('error', function (e) {
    if (failed) return;
    failed = true;
    console.error('写入临时文件失败: ' + e.message + ', 原文件保持不变');
    cleanupTmp();
    releaseLock();
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end('500 Internal Server Error\n');
  });

  // 客户端中断上传时丢弃临时文件, 保留原文件, 服务继续等待下一次请求
  req.on('aborted', function () {
    if (failed) return;
    failed = true;
    console.error('上传中断, 已丢弃临时文件, 原文件保持不变: ' + filePath);
    ws.destroy();
    res.destroy();
  });

  // fs 写流 destroy 后总会触发 close(即使 fd 尚未打开), 在此统一清理
  ws.on('close', function () {
    if (failed) {
      cleanupTmp();
      releaseLock();
    }
  });

  ws.on('finish', function () {
    if (failed) return;
    fs.rename(tmpPath, filePath, function (e) {
      if (e) {
        failed = true;
        console.error('覆盖目标文件失败: ' + e.message + ', 原文件保持不变');
        cleanupTmp();
        releaseLock();
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('500 Internal Server Error\n');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Connection': 'close'
      });
      res.end('OK\n');
      res.on('finish', function () {
        exitAfterClosed(res, '上传完成, 已覆盖文件: ' + filePath + ', 程序退出。');
      });
    });
  });

  req.pipe(ws);
}

const server = http.createServer(function (req, res) {
  // 去掉查询串后严格匹配指定的四位数路径, 其余一律 404
  const pathname = (req.url || '').split('?')[0];
  if (pathname !== urlPath) {
    send404(res);
    return;
  }
  if (req.method === 'GET') {
    handleGet(req, res);
  } else if (req.method === 'PUT') {
    handlePut(req, res);
  } else {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', 'Allow': 'GET, PUT' });
    res.end('405 Method Not Allowed\n');
  }
});

server.on('error', function (e) {
  if (e.code === 'EADDRINUSE') {
    console.error('错误: 端口 ' + opts.port + ' 已被占用, 可用 --port 指定其他端口');
  } else {
    console.error('服务错误: ' + e.message);
  }
  process.exit(1);
});

server.listen(opts.port, function () {
  const ip = getLocalIP();
  console.log('文件: ' + filePath);
  console.log('临时 URL: http://' + ip + ':' + opts.port + urlPath);
  console.log('  下载: curl -OJ http://' + ip + ':' + opts.port + urlPath);
  console.log('  上传: curl -T <本地文件> http://' + ip + ':' + opts.port + urlPath);
  console.log('上传或下载成功后程序将自动退出。');
});