// lib/cloud-ocr.js — 云端 OCR 适配器（可选，本地优先的备选方案）
//
// 默认**未配置**：调用时明确抛出错误，由上层提示用户「云端未配置，请改用本地 OCR 或手动录入」，
// 绝不伪造识别结果。
//
// 配置方式（环境变量，见 README）：
//   OPCGC_OCR_PROVIDER=baidu
//   OPCGC_BAIDU_API_KEY=xxxx
//   OPCGC_BAIDU_SECRET_KEY=xxxx
//
// 目前实现百度「通用文字识别（标准版）」：
//   https://ai.baidu.com/ai-doc/OCR/zk3h7xz52
// 说明：该实现未内置密钥实机验证，接入前请按百度文档确认接口参数。
'use strict';

const https = require('https');

function request(url, options, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, options, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data = {};
        try { data = JSON.parse(raw); } catch (_) { /* 非 JSON */ }
        resolve(data);
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

let tokenCache = { token: null, expires: 0 };

async function baiduAccessToken() {
  const key = process.env.OPCGC_BAIDU_API_KEY;
  const secret = process.env.OPCGC_BAIDU_SECRET_KEY;
  if (!key || !secret) {
    throw new Error('云端 OCR 未配置：缺少 OPCGC_BAIDU_API_KEY / OPCGC_BAIDU_SECRET_KEY');
  }
  if (tokenCache.token && tokenCache.expires > Date.now()) return tokenCache.token;

  const url = 'https://aip.baidubce.com/oauth/2.0/token?grant_type=client_credentials' +
    '&client_id=' + encodeURIComponent(key) +
    '&client_secret=' + encodeURIComponent(secret);
  const data = await request(url, { method: 'POST' });
  if (!data.access_token) {
    throw new Error('百度 OCR 鉴权失败：' + (data.error_description || data.error || '未知错误'));
  }
  tokenCache = { token: data.access_token, expires: Date.now() + ((data.expires_in || 2592000) - 60) * 1000 };
  return tokenCache.token;
}

async function baiduRecognize(buffer) {
  const token = await baiduAccessToken();
  const url = 'https://aip.baidubce.com/rest/2.0/ocr/v1/general_basic?access_token=' + token;
  const body = 'image=' + encodeURIComponent(buffer.toString('base64'));
  const data = await request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  }, body);
  if (data.error_code) {
    throw new Error('百度 OCR 错误：' + data.error_msg + '（code ' + data.error_code + '）');
  }
  const lines = (data.words_result || []).map(w => w.words);
  return lines.join('\n');
}

// 返回原始文本；字段提取与卡牌匹配复用 lib/ocr.js 的 analyze。
async function cloudRecognize(buffer, mime, langs) {
  const provider = process.env.OPCGC_OCR_PROVIDER || '';
  if (provider !== 'baidu') {
    throw new Error('云端 OCR 未配置：请设置 OPCGC_OCR_PROVIDER=baidu 及对应密钥，或改用本地 OCR');
  }
  const raw_text = await baiduRecognize(buffer);
  return { raw_text, provider: 'baidu' };
}

module.exports = { cloudRecognize };
