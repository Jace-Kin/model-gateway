'use strict';
const https = require('node:https');
const fs = require('node:fs');
const sources = [
  ['nvidia', 'https://docs.nvidia.com/nim/large-language-models/latest/about-nim-llm/release-notes.html'],
  ['sensenova', 'https://www.sensenova.cn/models'],
  ['dots', 'https://www.askdiandian.com/'],
];
function check([provider, url]) {
  return new Promise(resolve => {
    let settled = false;
    let status = null;
    const finish = fields => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ provider, url, checkedAt: new Date().toISOString(), httpStatus: status, ...fields });
    };
    const request = https.get(url, { headers: { 'User-Agent': 'model-gateway-source-check/1.0' } }, response => {
      status = response.statusCode;
      let size = 0;
      const chunks = [];
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) { finish({ error: 'Body exceeds 2 MiB', result: 'incomplete_response' }); request.destroy(); }
        else chunks.push(chunk);
      });
      response.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(body)?.[1]?.replace(/\s+/g, ' ').trim().slice(0, 300) || null;
        finish({ bytes: size, titleSnippet: title, redirectLocation: response.headers.location || null,
          result: status === 200 ? 'page_fetched_launch_date_not_established' : 'no_evidence_obtained_in_this_request' });
      });
      response.on('error', () => finish({ error: 'Response interrupted', result: 'no_evidence_obtained_in_this_request' }));
    });
    const timer = setTimeout(() => { finish({ error: 'Timeout after 20 seconds', result: 'no_evidence_obtained_in_this_request' }); request.destroy(); }, 20000);
    request.on('error', error => finish({ error: error.code || 'Connection failed', result: 'no_evidence_obtained_in_this_request' }));
  });
}
(async () => {
  const report = { scope: 'Single request per previously identified official page. No redirects or retries. HTTP status and title do not establish launch dates or absence of official evidence.', checks: await Promise.all(sources.map(check)) };
  const filename = 'official-page-check-' + Date.now() + '.json';
  fs.writeFileSync(filename, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(filename);
  console.log(JSON.stringify(report, null, 2));
  for (const file of ['launch-evidence-zenmux-final.json', 'launch-evidence-nim-sensenova-dots.json', 'launch-evidence-remaining-final.json']) JSON.parse(fs.readFileSync(file, 'utf8'));
  console.log('Evidence JSON syntax: PASS');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
