'use strict';

/**
 * 路由：用户报错一键反馈（“反馈给运维”）
 *
 * 设计：
 *  - 前端每个报错提示旁挂一个链接，点了带页面/错误文案/requestId 提交到本接口；
 *  - 不新建数据库表：落到后台控制台同款文件存储 backend/.admin-data/incidents.jsonl，
 *    由 dating-admin 的客服/运维后台直接读取队列（JSONL 只追加，处理状态单独写一行）；
 *  - 公开接口（登录页报错时还没有会话），匿名提交允许，按 IP 限流；
 *    带了有效 Authorization 的请求会附加 userId，便于运维定位。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ApiError } = require('../errors.cjs');

const INCIDENTS_FILE = 'incidents.jsonl';
const BACKEND_DIR = path.resolve(__dirname, '..', '..');

function dataDir(env) {
  const raw = env && env.ADMIN_DATA_DIR;
  if (raw && String(raw).trim() !== '') return path.resolve(BACKEND_DIR, String(raw).trim());
  return path.join(BACKEND_DIR, '.admin-data');
}

/** 去控制字符、截断；报错文案里常带邮箱/手机号，落盘前打码。 */
function cleanText(value, maxLen) {
  let text = String(value ?? '');
  text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  text = text.replace(/\r\n/g, '\n').trim();
  text = text
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[邮箱已打码]')
    .replace(/(?<!\d)(?:\+?86)?1[3-9]\d{9}(?!\d)/g, '[手机号已打码]')
    .replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, '[证件号已打码]');
  if (text.length > maxLen) text = text.slice(0, maxLen);
  return text;
}

async function createIncidentReport(ctx) {
  const body = ctx.body || {};
  const errorText = cleanText(body.errorText, 2000);
  if (!errorText) throw new ApiError('VALIDATION_ERROR', '缺少错误信息');

  let userId = ctx.userId || null;
  if (!userId && ctx.auth && typeof ctx.auth.verify === 'function') {
    try {
      const verified = await ctx.auth.verify({
        headers: ctx.req.headers,
        remoteAddress: ctx.req.socket && ctx.req.socket.remoteAddress,
        requestId: ctx.requestId
      });
      if (verified && verified.ok && verified.user) userId = verified.user.userId || null;
    } catch (_) {
      userId = null;
    }
  }

  const record = {
    kind: 'incident',
    id: crypto.randomUUID(),
    at: ctx.clock().toISOString(),
    userId,
    screen: cleanText(body.screen, 60) || null,
    route: cleanText(body.route, 200) || null,
    errorText,
    requestId: cleanText(body.requestId, 80) || null,
    note: cleanText(body.note, 1000) || null,
    ua: cleanText(body.ua, 300) || null
  };

  try {
    const dir = dataDir(ctx.env);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, INCIDENTS_FILE), JSON.stringify(record) + '\n', {
      encoding: 'utf8',
      mode: 0o600
    });
  } catch (error) {
    throw new ApiError('UPSTREAM_DB', '反馈暂时无法保存，请稍后再试');
  }

  if (ctx.logger && typeof ctx.logger.info === 'function') {
    ctx.logger.info('incident.report', {
      requestId: ctx.requestId,
      incidentId: record.id,
      screen: record.screen,
      userId
    });
  }
  return { id: record.id, at: record.at };
}

module.exports = { createIncidentReport, INCIDENTS_FILE };
