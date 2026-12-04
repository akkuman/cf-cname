#!/usr/bin/env node
// DNSPod DDNS：从 4ce 优选 IP 接口取各运营商延迟最低的 Cloudflare IP，按线路写入 DNSPod。
//
// 行为参考：
// https://github.com/uxiaohan/CloudflareIP-dnspod-ddns/blob/main/src/controller.js
// 与参考实现的差异见同目录 README.md（联通映射修正、只改 A/AAAA、失败处理等）。

import { isIP } from 'node:net';
import tencentcloud from 'tencentcloud-sdk-nodejs-dnspod';

const LINES = ['默认', '电信', '联通', '移动'];
// 运营商线路映射：移动 -> CM，联通 -> CU，电信 -> CT，默认 -> CT。
// 参考实现中联通/电信的映射有误（联通取 CM、电信取 CU），这里已修正。
const LINE_TO_CARRIER = { 移动: 'CM', 联通: 'CU', 电信: 'CT', 默认: 'CT' };
const CARRIERS = ['CM', 'CU', 'CT'];
const RECORD_TYPES = ['A', 'AAAA'];

const {
  TENCENTCLOUD_SECRET_ID: secretId,
  TENCENTCLOUD_SECRET_KEY: secretKey,
  DNSPOD_DOMAIN: domain,
  DNSPOD_SUBDOMAIN: subdomain,
  BEST_IP_API_URL: bestIpApiUrl = 'https://api.4ce.cn/api/bestCFIP',
  DRY_RUN: dryRunRaw = '',
  // 仅用于本地联调/测试时指向 mock 服务；默认走腾讯云官方域名。
  DNSPOD_ENDPOINT: dnspodEndpoint = 'https://dnspod.tencentcloudapi.com',
} = process.env;

const dryRun = /^(1|true|yes)$/i.test(dryRunRaw);

function log(...args) {
  console.log('[dnspod-ddns]', ...args);
}

function warn(...args) {
  console.warn('[dnspod-ddns]', ...args);
}

function fail(message) {
  throw new Error(message);
}

function requireEnv() {
  const missing = [
    ['TENCENTCLOUD_SECRET_ID', secretId],
    ['TENCENTCLOUD_SECRET_KEY', secretKey],
    ['DNSPOD_DOMAIN', domain],
    ['DNSPOD_SUBDOMAIN', subdomain],
  ]
    .filter(([, value]) => !value || !value.trim())
    .map(([name]) => name);
  if (missing.length > 0) {
    fail(`缺少必需环境变量：${missing.join(', ')}`);
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function ipFamily(ip) {
  return isIP(String(ip || ''));
}

function toPositiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function pickFastest(items, label) {
  const usable = (items || []).filter(item => ipFamily(item?.ip) > 0);
  if (usable.length === 0) {
    fail(`优选 IP 数据缺少可用的 ${label} 节点`);
  }
  return usable.reduce((best, item) => {
    const a = toPositiveNumber(item.latency);
    const b = toPositiveNumber(best.latency);
    if (a === null) return best;
    if (b === null) return item;
    return a < b ? item : best;
  });
}

async function fetchJson(url, { attempts = 3, timeoutMs = 20_000 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'user-agent': 'bayonet-dnspod-ddns/1.0' },
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}: ${text.slice(0, 300)}`);
      }
      return JSON.parse(text);
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        const wait = 1000 * 2 ** (attempt - 1);
        warn(`请求 ${url} 失败（第 ${attempt}/${attempts} 次）：${error.message}，${wait}ms 后重试`);
        await sleep(wait);
      }
    }
  }
  fail(`请求 ${url} 失败（已重试 ${attempts} 次）：${lastError?.message || '未知错误'}`);
}

// 兼容 4ce 接口的两种数据形态：
// 1. 新形态：{ items: [{ ip, line: 'CM'|'CU'|'CT'|'ALL'|'IPV6', latency, ... }] }
// 2. 旧形态：{ v4: { CM: [...], CU: [...], CT: [...] }, v6: { ... } }
function selectBestIp(data) {
  if (!data || typeof data !== 'object') {
    fail('优选 IP 接口返回的数据为空');
  }

  if (Array.isArray(data.items)) {
    const v4 = {};
    for (const carrier of CARRIERS) {
      v4[carrier] = pickFastest(
        data.items.filter(item => ipFamily(item?.ip) === 4 && item.line === carrier),
        `IPv4/${carrier}`,
      );
    }

    const byCarrier = {};
    let hasV6Carriers = true;
    for (const carrier of CARRIERS) {
      const candidates = data.items.filter(item => ipFamily(item?.ip) === 6 && item.line === carrier);
      if (candidates.length === 0) {
        hasV6Carriers = false;
        break;
      }
      byCarrier[carrier] = pickFastest(candidates, `IPv6/${carrier}`);
    }

    let v6;
    if (hasV6Carriers) {
      v6 = byCarrier;
    } else {
      // 当前接口的 IPv6 只有一组（line 为 IPV6），各线路共用同一个最优 IP。
      const single = pickFastest(
        data.items.filter(item => ipFamily(item?.ip) === 6),
        'IPv6',
      );
      v6 = { CM: single, CU: single, CT: single };
    }
    return { v4, v6 };
  }

  if (!data.v4 || !data.v6) {
    fail(`无法识别优选 IP 数据结构，顶层字段：${Object.keys(data).join(', ') || '空'}`);
  }

  const v4 = {};
  for (const carrier of CARRIERS) {
    v4[carrier] = pickFastest(data.v4?.[carrier], `IPv4/${carrier}`);
  }

  let v6;
  if (CARRIERS.every(carrier => Array.isArray(data.v6?.[carrier]) && data.v6[carrier].length > 0)) {
    v6 = {};
    for (const carrier of CARRIERS) {
      v6[carrier] = pickFastest(data.v6[carrier], `IPv6/${carrier}`);
    }
  } else {
    const flat = CARRIERS.flatMap(carrier => data.v6?.[carrier] || []);
    const single = pickFastest(flat, 'IPv6');
    v6 = { CM: single, CU: single, CT: single };
  }
  return { v4, v6 };
}

function buildDesired(selected) {
  const desired = { A: {}, AAAA: {} };
  for (const line of LINES) {
    const carrier = LINE_TO_CARRIER[line];
    const v4 = selected.v4[carrier]?.ip;
    const v6 = selected.v6[carrier]?.ip;
    if (ipFamily(v4) !== 4) {
      fail(`线路「${line}」的 IPv4 地址无效：${v4}`);
    }
    if (ipFamily(v6) !== 6) {
      fail(`线路「${line}」的 IPv6 地址无效：${v6}`);
    }
    desired.A[line] = v4;
    desired.AAAA[line] = v6;
  }
  return desired;
}

function createDnspodClient() {
  const endpointUrl = new URL(dnspodEndpoint);
  const clientConfig = {
    credential: { secretId, secretKey },
    profile: {
      httpProfile: {
        endpoint: endpointUrl.host,
        protocol: `${endpointUrl.protocol}//`,
        reqTimeout: 20,
      },
    },
  };
  return new tencentcloud.dnspod.v20210323.Client(clientConfig);
}

function describeSdkError(error) {
  return [error?.code, error?.message, error?.requestId ? `RequestId=${error.requestId}` : '']
    .filter(Boolean)
    .join('，');
}

async function callSdk(client, action, params) {
  try {
    return await client[action](params);
  } catch (error) {
    fail(`DNSPod ${action} 失败：${describeSdkError(error) || error}`);
  }
}

async function listRecords(client, domainName) {
  const limit = 3000;
  const records = [];
  for (let offset = 0; ; ) {
    const response = await callSdk(client, 'DescribeRecordList', {
      Domain: domainName,
      Offset: offset,
      Limit: limit,
    });
    const page = response.RecordList || [];
    records.push(...page);
    offset += page.length;
    const total = toPositiveNumber(response.RecordCountInfo?.TotalCount);
    if (page.length < limit || (total !== null && offset >= total)) {
      break;
    }
    if (offset > 100_000) {
      fail('DescribeRecordList 分页异常：记录数超过 100000，已中止');
    }
  }
  return records;
}

async function main() {
  requireEnv();

  const apiResponse = await fetchJson(bestIpApiUrl);
  if (!apiResponse?.success) {
    fail('优选 IP 接口返回 success=false，本次不更新 DNSPod');
  }
  const selected = selectBestIp(apiResponse.data);
  const desired = buildDesired(selected);
  log(`已获取优选 IP（接口 updatedAt=${apiResponse.data?.updatedAt || '未知'}）`);
  for (const type of RECORD_TYPES) {
    log(`${type} 目标：${LINES.map(line => `${line}=${desired[type][line]}`).join('，')}`);
  }

  const client = createDnspodClient();
  const records = await listRecords(client, domain);
  const matching = records.filter(record => record.Name === subdomain && LINES.includes(record.Line));
  log(`DNSPod 共 ${records.length} 条记录，匹配子域「${subdomain}」且线路受支持的 ${matching.length} 条`);
  if (matching.length === 0) {
    warn(
      `未找到子域「${subdomain}」下线路为 ${LINES.join('/')} 的记录，请检查 DNSPOD_SUBDOMAIN 配置；` +
        '根记录应填 @',
    );
  }

  const skippedTypes = new Set();
  const updates = [];
  let unchanged = 0;
  for (const record of matching) {
    if (!RECORD_TYPES.includes(record.Type)) {
      skippedTypes.add(record.Type);
      continue;
    }
    const wanted = desired[record.Type][record.Line];
    if (!wanted) {
      continue;
    }
    if (record.Value === wanted) {
      unchanged += 1;
      continue;
    }
    updates.push({ record, wanted });
  }

  if (skippedTypes.size > 0) {
    warn(
      `跳过非 A/AAAA 记录类型：${[...skippedTypes].join(', ')}` +
        '（参考实现会向任意类型写入 IPv6，这里只处理 A/AAAA）',
    );
  }
  log(`值已一致 ${unchanged} 条，需要更新 ${updates.length} 条`);

  let failed = 0;
  for (const { record, wanted } of updates) {
    const change = `${record.Type} ${record.Line}（${record.Name}）：${record.Value} -> ${wanted}`;
    if (dryRun) {
      log(`[dry-run] 计划更新 ${change}`);
      continue;
    }
    try {
      const payload = {
        Domain: domain,
        RecordId: record.RecordId,
        SubDomain: record.Name,
        RecordType: record.Type,
        RecordLine: record.Line,
        RecordLineId: record.LineId,
        Value: wanted,
      };
      const ttl = toPositiveNumber(record.TTL);
      if (ttl !== null) {
        payload.TTL = ttl; // 保留原 TTL，避免 ModifyRecord 默认值覆盖
      }
      await callSdk(client, 'ModifyRecord', payload);
      log(`已更新 ${change}`);
    } catch (error) {
      failed += 1;
      console.error(`[dnspod-ddns] 更新失败 ${change}：${error.message}`);
    }
  }

  if (dryRun) {
    log('dry-run 模式结束，未修改 DNSPod');
    return;
  }

  if (failed > 0) {
    fail(`有 ${failed} 条记录更新失败`);
  }
  log(`完成：${updates.length} 条已更新，${unchanged} 条无需变更`);
}

main().catch(error => {
  console.error(`[dnspod-ddns] 执行失败：${error.message}`);
  process.exitCode = 1;
});
