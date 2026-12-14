// ── Googleスプレッドシート連携 ──
const PTA_SPREADSHEET_ID = '1MJXsjqti4JpIlVVL6McBfvei7h3oHO1YWARQ6Ga7kcg';
const PTA_SHEET_RANGE = 'シート1!A:G';

function b64url(bytes) {
  let str;
  if (typeof bytes === 'string') {
    str = btoa(bytes);
  } else {
    str = btoa(String.fromCharCode(...new Uint8Array(bytes)));
  }
  return str.replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function getGoogleAccessToken(env) {
  const raw = env.GOOGLE_SERVICE_ACCOUNT_KEY.trim();
  // Base64エンコードされたJSON、または生のJSONどちらにも対応
  const jsonText = raw.startsWith('{') ? raw : atob(raw);
  const key = JSON.parse(jsonText);
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iss: key.client_email,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  };
  const unsigned = b64url(JSON.stringify(header)) + '.' + b64url(JSON.stringify(payload));

  const pem = key.private_key
    .replace('-----BEGIN PRIVATE KEY-----', '')
    .replace('-----END PRIVATE KEY-----', '')
    .replace(/\s/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));

  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    der.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(unsigned)
  );
  const jwt = unsigned + '.' + b64url(sig);

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  const data = await res.json();
  if (!data.access_token) throw new Error('token error: ' + JSON.stringify(data));
  return data.access_token;
}

// タブ名として使えない文字を除去し、100文字以内に収める
function sanitizeSheetTitle(title) {
  const clean = (title || '会合').replace(/[\[\]\*\?\/\\:]/g, '').trim();
  return (clean || '会合').slice(0, 90);
}

// スプレッドシート内の既存タブ一覧を取得
async function getSheetTitles(token) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${PTA_SPREADSHEET_ID}?fields=sheets.properties.title`;
  const res = await fetch(url, { headers: { 'Authorization': `Bearer ${token}` } });
  const data = await res.json();
  return (data.sheets || []).map(s => s.properties.title);
}

// タブが無ければ作成し、見出し行を入れる
async function ensureSheetTab(token, sheetTitle, existingTitles) {
  if (existingTitles.includes(sheetTitle)) return;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${PTA_SPREADSHEET_ID}:batchUpdate`;
  await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      requests: [{ addSheet: { properties: { title: sheetTitle } } }],
    }),
  });
  existingTitles.push(sheetTitle);
  const headerRow = ['日時', '氏名', '役職', '地区・担当', 'クラス', '出欠', '理由'];
  const headerUrl = `https://sheets.googleapis.com/v4/spreadsheets/${PTA_SPREADSHEET_ID}/values/${encodeURIComponent(sheetTitle + '!A1:G1')}?valueInputOption=USER_ENTERED`;
  await fetch(headerUrl, {
    method: 'PUT',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ values: [headerRow] }),
  });
}

function recordToRow(record) {
  const roleParts = (record.role || '').split(' / ');
  return [
    record.time || '',
    record.name || '',
    roleParts[0] || '',
    roleParts[1] || '',
    record.cls || '',
    record.status || '',
    record.reason || '',
  ];
}

// index.htmlの役職順に合わせた並び順
const ROLE_ORDER = ['会長', '副会長', '監事', '幹事', '地区委員', '校長・教頭・教務主任'];
const KANJI_SUB_ORDER = ['110番', '人権', '人権・給食', '広報', 'サポート'];

function roleSortKey(row) {
  const roleBase = row[2] || '';
  const roleDetail = row[3] || '';
  const primary = ROLE_ORDER.includes(roleBase) ? ROLE_ORDER.indexOf(roleBase) : ROLE_ORDER.length;
  let secondary = 0;
  if (roleBase === '幹事') {
    secondary = KANJI_SUB_ORDER.includes(roleDetail) ? KANJI_SUB_ORDER.indexOf(roleDetail) : KANJI_SUB_ORDER.length;
  } else if (roleBase === '地区委員') {
    const m = roleDetail.match(/(\d+)/);
    secondary = m ? parseInt(m[1], 10) : 999;
  }
  return [primary, secondary, row[0] || ''];
}

function sortRowsByRole(rows) {
  return rows.slice().sort((a, b) => {
    const ka = roleSortKey(a), kb = roleSortKey(b);
    if (ka[0] !== kb[0]) return ka[0] - kb[0];
    if (ka[1] !== kb[1]) return ka[1] - kb[1];
    return ka[2] < kb[2] ? -1 : ka[2] > kb[2] ? 1 : 0;
  });
}

// 指定タブの既存データ行（見出しを除く）を取得
async function getExistingRows(token, sheetTitle) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${PTA_SPREADSHEET_ID}/values/${encodeURIComponent(sheetTitle + '!A2:G')}`;
  const res = await fetch(url, { headers: { 'Authorization': `Bearer ${token}` } });
  const data = await res.json();
  return data.values || [];
}

// 指定タブのデータ行（見出しを除く）を丸ごと上書き。書き込み範囲より下に残っている古い行（重複整理で減った分など）も消す
async function writeRows(token, sheetTitle, rows) {
  const endRow = rows.length + 1;
  const range = `${sheetTitle}!A2:G${endRow}`;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${PTA_SPREADSHEET_ID}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ values: rows }),
  });
  if (!res.ok) throw new Error(`Sheets API error (${sheetTitle}): ` + (await res.text()));
  // 今回書いた範囲より下（例えば重複整理で行数が減った場合の残骸）をクリア
  const clearRange = `${sheetTitle}!A${endRow + 1}:G3000`;
  const clearUrl = `https://sheets.googleapis.com/v4/spreadsheets/${PTA_SPREADSHEET_ID}/values/${encodeURIComponent(clearRange)}:clear`;
  await fetch(clearUrl, { method: 'POST', headers: { 'Authorization': `Bearer ${token}` } });
}

// PTAチェックイン記録を、会合名タブに反映し役職順に並び替え（ベストエフォート：失敗してもチェックイン自体は成功扱い）
async function appendPtaRecordToSheet(env, record, meetingTitle) {
  try {
    if (!env.GOOGLE_SERVICE_ACCOUNT_KEY) return;
    const token = await getGoogleAccessToken(env);
    const sheetTitle = sanitizeSheetTitle(meetingTitle);
    const existingTitles = await getSheetTitles(token);
    await ensureSheetTab(token, sheetTitle, existingTitles);
    const existingRows = await getExistingRows(token, sheetTitle);
    existingRows.push(recordToRow(record));
    await writeRows(token, sheetTitle, sortRowsByRole(existingRows));
  } catch (e) {
    console.error('スプレッドシート反映失敗:', e.message);
  }
}

// 指定の会合の記録一覧で、スプレッドシートのタブを丸ごと同期し直す（重複整理後に使用）
async function syncPtaMeetingToSheet(env, meetingTitle, records) {
  try {
    if (!env.GOOGLE_SERVICE_ACCOUNT_KEY) return;
    const token = await getGoogleAccessToken(env);
    const sheetTitle = sanitizeSheetTitle(meetingTitle);
    const existingTitles = await getSheetTitles(token);
    await ensureSheetTab(token, sheetTitle, existingTitles);
    await writeRows(token, sheetTitle, sortRowsByRole(records.map(recordToRow)));
  } catch (e) {
    console.error('スプレッドシート同期失敗:', e.message);
  }
}

// 過去分をまとめて一括反映（会合ごとにタブを分け、役職順に並べて反映。何度実行しても上書きされるだけで重複しない）
async function backfillPtaRecordsToSheet(env) {
  if (!env.GOOGLE_SERVICE_ACCOUNT_KEY) throw new Error('GOOGLE_SERVICE_ACCOUNT_KEY未設定');
  const data = await env.HAIYO_KV.get('meetings', 'json') || {};
  const token = await getGoogleAccessToken(env);
  const existingTitles = await getSheetTitles(token);
  let total = 0;
  for (const id of Object.keys(data)) {
    const records = data[id].records || [];
    if (records.length === 0) continue;
    const sheetTitle = sanitizeSheetTitle(data[id].title);
    await ensureSheetTab(token, sheetTitle, existingTitles);
    const rows = sortRowsByRole(records.map(recordToRow));
    await writeRows(token, sheetTitle, rows);
    total += rows.length;
  }
  return total;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/armband/records') {
      return handleArmband(request, env, url);
    }
    if (url.pathname.startsWith('/api/nisshi')) {
      return handleNisshi(request, env, url);
    }
    if (url.pathname === '/nisshi/input') {
      return new Response(NISSHI_INPUT_HTML, {
        headers: {'Content-Type': 'text/html;charset=utf-8'},
      });
    }
    if (url.pathname.startsWith('/api/parking')) {
      return handleParking(request, env, url);
    }
    if (url.pathname.startsWith('/api/molkky')) {
      return handleMolkky(request, env, url);
    }
    if (url.pathname.startsWith('/api/')) {
      return handleAPI(request, env, url);
    }
    return env.ASSETS.fetch(request);
  }
};

// ── モルック得点表（イベント単位でチーム得点をKVに保存、複数端末で共有） ──
async function handleMolkky(request, env, url) {
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
  if (request.method === 'OPTIONS') return new Response(null, { headers });

  const EVENTS_KEY = 'molkky_events';
  const dataKey = (id) => 'molkky_data_' + id;

  try {
    // GET /api/molkky/events - イベント一覧
    if (url.pathname === '/api/molkky/events' && request.method === 'GET') {
      const ev = await env.HAIYO_KV.get(EVENTS_KEY, 'json') || { events: {} };
      return new Response(JSON.stringify(ev), { headers });
    }

    // POST /api/molkky/events - イベント作成 { name }
    if (url.pathname === '/api/molkky/events' && request.method === 'POST') {
      const body = await request.json();
      const ev = await env.HAIYO_KV.get(EVENTS_KEY, 'json') || { events: {} };
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      ev.events[id] = { name: body.name || 'モルック大会', created: Date.now() };
      await env.HAIYO_KV.put(EVENTS_KEY, JSON.stringify(ev));
      return new Response(JSON.stringify({ ok: true, id }), { headers });
    }

    // DELETE /api/molkky/events/:id - イベント削除
    if (url.pathname.match(/^\/api\/molkky\/events\/[^/]+$/) && request.method === 'DELETE') {
      const id = decodeURIComponent(url.pathname.split('/').pop());
      const ev = await env.HAIYO_KV.get(EVENTS_KEY, 'json') || { events: {} };
      delete ev.events[id];
      await env.HAIYO_KV.put(EVENTS_KEY, JSON.stringify(ev));
      await env.HAIYO_KV.delete(dataKey(id));
      return new Response(JSON.stringify({ ok: true }), { headers });
    }

    // GET /api/molkky/events/:id/data - チーム得点取得
    if (url.pathname.match(/^\/api\/molkky\/events\/[^/]+\/data$/) && request.method === 'GET') {
      const id = url.pathname.split('/')[4];
      const data = await env.HAIYO_KV.get(dataKey(id), 'json') || { teams: {} };
      return new Response(JSON.stringify(data), { headers });
    }

    // PUT /api/molkky/events/:id/data - チーム得点保存
    if (url.pathname.match(/^\/api\/molkky\/events\/[^/]+\/data$/) && request.method === 'PUT') {
      const id = url.pathname.split('/')[4];
      const data = await request.json();
      await env.HAIYO_KV.put(dataKey(id), JSON.stringify(data));
      return new Response(JSON.stringify({ ok: true }), { headers });
    }

    return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers });
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message }), { status: 500, headers });
  }
}

async function handleNisshi(request, env, url) {
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };

  if (request.method === 'OPTIONS') return new Response(null, { headers });

  const KV_KEY = 'nisshi_records';

  try {
    // GET /api/nisshi/records
    if (url.pathname === '/api/nisshi/records' && request.method === 'GET') {
      const records = await env.HAIYO_KV.get(KV_KEY, 'json') || [];
      return new Response(JSON.stringify(records), { headers });
    }

    // POST /api/nisshi/records
    if (url.pathname === '/api/nisshi/records' && request.method === 'POST') {
      const record = await request.json();
      const records = await env.HAIYO_KV.get(KV_KEY, 'json') || [];
      records.push(record);
      await env.HAIYO_KV.put(KV_KEY, JSON.stringify(records));
      return new Response(JSON.stringify({ ok: true }), { headers });
    }

    // PUT /api/nisshi/records/:id
    if (url.pathname.match(/^\/api\/nisshi\/records\/[^/]+$/) && request.method === 'PUT') {
      const recId = decodeURIComponent(url.pathname.split('/').pop());
      const updated = await request.json();
      const records = await env.HAIYO_KV.get(KV_KEY, 'json') || [];
      const idx = records.findIndex((r, i) => (r._id || String(i)) === recId);
      if (idx === -1) {
        return new Response(JSON.stringify({ error: 'record not found' }), { status: 404, headers });
      }
      records[idx] = { ...records[idx], ...updated };
      await env.HAIYO_KV.put(KV_KEY, JSON.stringify(records));
      return new Response(JSON.stringify({ ok: true }), { headers });
    }

        // DELETE /api/nisshi/records/:id
    if (url.pathname.match(/^\/api\/nisshi\/records\/[^/]+$/) && request.method === 'DELETE') {
      const recId = decodeURIComponent(url.pathname.split('/').pop());
      const records = await env.HAIYO_KV.get(KV_KEY, 'json') || [];
      const idx = records.findIndex((r, i) => (r._id || String(i)) === recId);
      if (idx === -1) {
        return new Response(JSON.stringify({ error: 'record not found' }), { status: 404, headers });
      }
      records.splice(idx, 1);
      await env.HAIYO_KV.put(KV_KEY, JSON.stringify(records));
      return new Response(JSON.stringify({ ok: true }), { headers });
    }

    return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers });
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message }), { status: 500, headers });
  }
}

function normalizeName(s) {
  // 全角・半角スペースを除去して比較（「林 里美」と「林里美」を同一人物として扱う）
  return (s || '').replace(/[\s\u3000]/g, '');
}

// 二重登録の判定キー
// ・松一小PTA（役職ベース／index.html）: 役職（role）＋保護者名（name） が同じなら同一人物とみなす
//   （クラス・子供の名前は問わない＝兄弟姉妹で別クラス・別の子の名前で登録しても同一人物として重複扱いにする）
//   （保護者名の表記ゆれ「林 里美」「林里美」は無視する）
// ・サポート運営（support-checkin.html）: 役職が無いのでクラス＋保護者名＋子供の名前で判定（名前は表記ゆれを無視）
// ・西武文理サポーター（isSeibu）: 生徒名＋保護者名で判定（表記ゆれを無視）
function isDuplicateRecord(existing, incoming, isSeibu, isSupport) {
  if (isSeibu) {
    return normalizeName(existing.studentName) === normalizeName(incoming.studentName)
      && normalizeName(existing.parent) === normalizeName(incoming.parent);
  }
  if (isSupport) {
    return (existing.cls || '') === (incoming.cls || '')
      && normalizeName(existing.name) === normalizeName(incoming.name)
      && normalizeName(existing.childName) === normalizeName(incoming.childName);
  }
  return (existing.role || '') === (incoming.role || '')
    && normalizeName(existing.name) === normalizeName(incoming.name);
}

async function handleAPI(request, env, url) {
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };

  if (request.method === 'OPTIONS') return new Response(null, { headers });

  // GET /api/pta/debug-key - シークレットが読めているか確認する一時診断用
  if (url.pathname === '/api/pta/debug-key' && request.method === 'GET') {
    const has = !!env.GOOGLE_SERVICE_ACCOUNT_KEY;
    const len = has ? env.GOOGLE_SERVICE_ACCOUNT_KEY.length : 0;
    const preview = has ? env.GOOGLE_SERVICE_ACCOUNT_KEY.slice(0, 10) : '';
    return new Response(JSON.stringify({ hasKey: has, length: len, preview }), { headers });
  }

  // GET /api/pta/backfill-sheet?key=matsui2026 - 過去分を一括でスプレッドシートに反映（1回限り）
  if (url.pathname === '/api/pta/backfill-sheet' && request.method === 'GET') {
    if (url.searchParams.get('key') !== 'matsui2026') {
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers });
    }
    try {
      const count = await backfillPtaRecordsToSheet(env);
      return new Response(JSON.stringify({ ok: true, added: count }), { headers });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 500, headers });
    }
  }

  const isSupport = url.pathname.startsWith('/api/support/');
  const isSeibu = url.pathname.startsWith('/api/seibu/');
  const KV_KEY = isSeibu ? 'seibu_events' : isSupport ? 'support_meetings' : 'meetings';
  const basePath = isSeibu ? '/api/seibu' : isSupport ? '/api/support' : '/api';
  const meetingsPath = basePath + (isSeibu ? '/events' : '/meetings');

  try {
    // GET /meetings - 全取得
    if (url.pathname === meetingsPath && request.method === 'GET') {
      const data = await env.HAIYO_KV.get(KV_KEY, 'json') || {};
      return new Response(JSON.stringify(data), { headers });
    }

    // GET /meetings/:id
    if (url.pathname.startsWith(meetingsPath + '/') && request.method === 'GET') {
      const parts = url.pathname.replace(meetingsPath + '/', '').split('/');
      const id = parts[0];
      const data = await env.HAIYO_KV.get(KV_KEY, 'json') || {};
      const meeting = data[id];
      if (!meeting) return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers });
      return new Response(JSON.stringify(meeting), { headers });
    }

    // POST /meetings - 作成
    if (url.pathname === meetingsPath && request.method === 'POST') {
      const meeting = await request.json();
      const data = await env.HAIYO_KV.get(KV_KEY, 'json') || {};
      data[meeting.id] = meeting;
      await env.HAIYO_KV.put(KV_KEY, JSON.stringify(data));
      return new Response(JSON.stringify({ ok: true }), { headers });
    }

    // POST /meetings/:id/records - 1件追記（競合防止）
    if (url.pathname.match(new RegExp(`^${meetingsPath}/[^/]+/records$`)) && request.method === 'POST') {
      const id = url.pathname.replace(meetingsPath + '/', '').split('/')[0];
      const record = await request.json();
      // リトライ付きで追記
      for (let i = 0; i < 3; i++) {
        const data = await env.HAIYO_KV.get(KV_KEY, 'json') || {};
        if (!data[id]) return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers });
        // 二重登録チェック（サーバーサイド）
        const records = data[id].records || [];
        const dup = records.find(r => isDuplicateRecord(r, record, isSeibu, isSupport));
        if (dup) {
          // 既に登録済み → 上書きせず「登録済み」を返す（修正は編集ボタンから行う）
          return new Response(JSON.stringify({ error: 'duplicate', record: dup }), { headers });
        }
        records.push(record);
        data[id].records = records;
        // attendeesも更新
        if (record.status === '出席' && record.cls && record.cls !== 'なし') {
          data[id].attendees = data[id].attendees || {};
          const cls = record.cls.split('・')[0];
          data[id].attendees[cls] = (data[id].attendees[cls] || 0) + 1;
        }
        try {
          await env.HAIYO_KV.put(KV_KEY, JSON.stringify(data));
          // 松一小PTA（役職ベース）のチェックインのみスプレッドシートにも反映
          if (!isSeibu && !isSupport) {
            await appendPtaRecordToSheet(env, record, data[id].title);
          }
          return new Response(JSON.stringify({ ok: true, record }), { headers });
        } catch (e) {
          if (i === 2) throw e;
          await new Promise(r => setTimeout(r, 100));
        }
      }
    }

    // POST /meetings/:id/dedupe - 既に重複登録されている分を1件のみに整理（最新の記録を残す）
    if (url.pathname.match(new RegExp(`^${meetingsPath}/[^/]+/dedupe$`)) && request.method === 'POST') {
      const id = url.pathname.replace(meetingsPath + '/', '').split('/')[0];
      const data = await env.HAIYO_KV.get(KV_KEY, 'json') || {};
      if (!data[id]) return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers });
      const records = data[id].records || [];
      const keyOf = r => isSeibu
        ? `${normalizeName(r.studentName)}::${normalizeName(r.parent)}`
        : isSupport
          ? `${r.cls || ''}::${normalizeName(r.name)}::${normalizeName(r.childName)}`
          : `${r.role || ''}::${normalizeName(r.name)}`;
      const latestByKey = new Map();
      records.forEach(r => {
        const k = keyOf(r);
        const cur = latestByKey.get(k);
        // time文字列が新しい（または同じ）ものを残す。timeが無ければ後勝ち
        if (!cur || !r.time || !cur.time || r.time >= cur.time) latestByKey.set(k, r);
      });
      const deduped = Array.from(latestByKey.values());
      const removed = records.length - deduped.length;
      data[id].records = deduped;
      // attendeesを再集計
      if (!isSeibu) {
        const attendees = {};
        deduped.forEach(r => {
          if (r.status === '出席' && r.cls && r.cls !== 'なし') {
            const cls = r.cls.split('・')[0];
            attendees[cls] = (attendees[cls] || 0) + 1;
          }
        });
        data[id].attendees = attendees;
      }
      await env.HAIYO_KV.put(KV_KEY, JSON.stringify(data));
      // 松一小PTA（役職ベース）のみスプレッドシートも重複整理後の内容に同期
      if (!isSeibu && !isSupport) {
        await syncPtaMeetingToSheet(env, data[id].title, deduped);
      }
      return new Response(JSON.stringify({ ok: true, removed, total: deduped.length }), { headers });
    }

    // PUT /meetings/:id/records/:idx - 1件修正
    if (url.pathname.match(new RegExp(`^${meetingsPath}/[^/]+/records/\\d+$`)) && request.method === 'PUT') {
      const parts = url.pathname.replace(meetingsPath + '/', '').split('/');
      const id = parts[0];
      const idx = parseInt(parts[2]);
      const update = await request.json();
      const data = await env.HAIYO_KV.get(KV_KEY, 'json') || {};
      if (!data[id]) return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers });
      const records = data[id].records || [];
      if (idx < 0 || idx >= records.length) return new Response(JSON.stringify({ error: 'index out of range' }), { status: 400, headers });
      records[idx] = { ...records[idx], ...update };
      data[id].records = records;
      await env.HAIYO_KV.put(KV_KEY, JSON.stringify(data));
      return new Response(JSON.stringify({ ok: true }), { headers });
    }

    // DELETE /meetings/:id/records/:idx - 1件削除
    if (url.pathname.match(new RegExp(`^${meetingsPath}/[^/]+/records/\\d+$`)) && request.method === 'DELETE') {
      const parts = url.pathname.replace(meetingsPath + '/', '').split('/');
      const id = parts[0];
      const idx = parseInt(parts[2]);
      const data = await env.HAIYO_KV.get(KV_KEY, 'json') || {};
      if (!data[id]) return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers });
      const records = data[id].records || [];
      if (idx < 0 || idx >= records.length) return new Response(JSON.stringify({ error: 'index out of range' }), { status: 400, headers });
      records.splice(idx, 1);
      data[id].records = records;
      await env.HAIYO_KV.put(KV_KEY, JSON.stringify(data));
      return new Response(JSON.stringify({ ok: true }), { headers });
    }

    // PUT /meetings/:id - メタ情報更新（memo, date, title等）
    if (url.pathname.startsWith(meetingsPath + '/') && request.method === 'PUT') {
      const id = url.pathname.replace(meetingsPath + '/', '').split('/')[0];
      const update = await request.json();
      const data = await env.HAIYO_KV.get(KV_KEY, 'json') || {};
      if (!data[id]) return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers });
      // recordsの上書きは受け付けない（追記エンドポイントを使う）
      const { records, ...safeUpdate } = update;
      data[id] = { ...data[id], ...safeUpdate };
      await env.HAIYO_KV.put(KV_KEY, JSON.stringify(data));
      return new Response(JSON.stringify({ ok: true }), { headers });
    }

    // DELETE /meetings/:id
    if (url.pathname.startsWith(meetingsPath + '/') && request.method === 'DELETE') {
      const id = url.pathname.replace(meetingsPath + '/', '').split('/')[0];
      const data = await env.HAIYO_KV.get(KV_KEY, 'json') || {};
      delete data[id];
      await env.HAIYO_KV.put(KV_KEY, JSON.stringify(data));
      return new Response(JSON.stringify({ ok: true }), { headers });
    }

    // GET /api/seibu/manual/:eventId - 手動入力データ取得
    if (url.pathname.match(new RegExp(`^${basePath}/manual/[^/]+$`)) && request.method === 'GET' && isSeibu) {
      const eventId = url.pathname.split('/').pop();
      const manualKey = 'seibu_manual_' + eventId;
      const data = await env.HAIYO_KV.get(manualKey, 'json') || {};
      return new Response(JSON.stringify(data), { headers });
    }

    // DELETE /api/seibu/manual/:eventId/deleted - 削除リストをリセット
    if (url.pathname.match(new RegExp(`^${basePath}/manual/[^/]+/deleted$`)) && request.method === 'GET' && isSeibu) {
      const eventId = url.pathname.split('/').slice(-2)[0];
      const manualKey = 'seibu_manual_' + eventId;
      const data = await env.HAIYO_KV.get(manualKey, 'json') || {};
      data.__deleted = [];
      await env.HAIYO_KV.put(manualKey, JSON.stringify(data));
      return new Response(JSON.stringify({ ok: true, message: '削除リストをリセットしました' }), { headers });
    }

    // POST /api/seibu/manual/:eventId - 手動入力データ保存
    if (url.pathname.match(new RegExp(`^${basePath}/manual/[^/]+$`)) && request.method === 'POST' && isSeibu) {
      const eventId = url.pathname.split('/').pop();
      const manualKey = 'seibu_manual_' + eventId;
      const body = await request.json();
      await env.HAIYO_KV.put(manualKey, JSON.stringify(body));
      return new Response(JSON.stringify({ ok: true }), { headers });
    }

    return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers });
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message }), { status: 500, headers });
  }
}

const NISSHI_INPUT_HTML = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>PTA 業務日誌 - 記録する</title>
<style>
:root{
  --green:#2d6a4f;--forest:#1b4332;--lime:#d8f3dc;
  --amber:#f4a261;--amber-light:#fff3e0;
  --ink:#1a1a1a;--muted:#6b7280;--bg:#f9fafb;--card:#fff;
  --radius:14px;--shadow:0 2px 12px rgba(0,0,0,.08);
}
*{box-sizing:border-box;margin:0;padding:0;}
body{font-family:'Hiragino Sans','Noto Sans JP',sans-serif;background:var(--bg);color:var(--ink);min-height:100vh;}
.topbar{background:var(--forest);color:#fff;padding:14px 20px;display:flex;align-items:center;justify-content:space-between;}
.topbar h1{font-size:1.05rem;font-weight:700;letter-spacing:.03em;}
.pill{background:rgba(255,255,255,.18);border-radius:20px;padding:3px 10px;font-size:.72rem;}
.pane{padding:16px;max-width:540px;margin:0 auto;}
.card{background:var(--card);border-radius:var(--radius);box-shadow:var(--shadow);padding:20px;margin-bottom:14px;}
.card-head{font-weight:700;font-size:.92rem;margin-bottom:14px;color:var(--forest);}
.step-label{font-size:.78rem;font-weight:600;color:var(--muted);text-transform:uppercase;letter-spacing:.05em;margin-bottom:6px;}
.inp,.sel,.textarea{width:100%;border:1.5px solid #e5e7eb;border-radius:10px;padding:11px 14px;font-size:.92rem;font-family:inherit;background:#fff;color:var(--ink);outline:none;transition:border .2s;}
.inp:focus,.sel:focus,.textarea:focus{border-color:var(--green);}
.textarea{resize:vertical;min-height:80px;}
.btn{border:none;border-radius:10px;padding:12px 20px;font-size:.9rem;font-weight:600;cursor:pointer;transition:all .15s;font-family:inherit;}
.btn-green{background:var(--green);color:#fff;}
.btn-green:hover{background:var(--forest);}
.btn-ghost{background:#f3f4f6;color:var(--ink);}
.btn-ghost:hover{background:#e5e7eb;}
.btn-sm{padding:6px 12px;font-size:.78rem;}
.w100{width:100%;}
.mb10{margin-bottom:10px;}
.mb14{margin-bottom:14px;}
.mb16{margin-bottom:16px;}
.steps{display:flex;justify-content:center;gap:6px;margin-bottom:20px;}
.step{width:28px;height:6px;border-radius:3px;background:#e5e7eb;transition:background .3s;}
.step.done{background:var(--green);}
.step.active{background:var(--amber);}
.role-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:4px;}
.role-btn{border:2px solid #e5e7eb;border-radius:10px;padding:10px 8px;font-size:.82rem;font-weight:600;background:#fff;color:var(--ink);cursor:pointer;text-align:center;transition:all .15s;}
.role-btn:hover{border-color:var(--green);background:var(--lime);}
.role-btn.selected{border-color:var(--green);background:var(--lime);color:var(--forest);}
.sub-list{display:flex;flex-direction:column;gap:6px;margin-top:8px;}
.sub-btn{border:1.5px solid #e5e7eb;border-radius:8px;padding:9px 12px;font-size:.82rem;background:#fff;cursor:pointer;text-align:left;transition:all .15s;}
.sub-btn:hover{border-color:var(--green);background:var(--lime);}
.sub-btn.selected{border-color:var(--green);background:var(--lime);color:var(--forest);font-weight:600;}
.cls-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;}
.cls-btn{border:1.5px solid #e5e7eb;border-radius:8px;padding:8px 4px;font-size:.8rem;background:#fff;cursor:pointer;text-align:center;transition:all .15s;}
.cls-btn:hover,.cls-btn.selected{border-color:var(--green);background:var(--lime);color:var(--forest);font-weight:600;}
.confirm-row{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #f3f4f6;font-size:.86rem;}
.confirm-label{color:var(--muted);font-size:.78rem;}
.confirm-val{font-weight:600;}
</style>
</head>
<body>

<div class="topbar">
  <h1>📝 PTA 業務日誌</h1>
  <span class="pill">記録する</span>
</div>

<div class="pane">
  <div id="step-area"></div>
</div>

<script>
const API='/api/nisshi';
function $(id){return document.getElementById(id);}
const api={
  async post(path,body){const r=await fetch(API+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});return r.json();}
};

const ROLES=[
  {name:'会長',sub:[]},
  {name:'副会長',sub:[]},
  {name:'監事',sub:[]},
  {name:'会計幹事',sub:[]},
  {name:'幹事',sub:['110番','人権','人権・給食','広報','サポート']},
  {name:'地区委員',sub:['箭弓町','松山A','松山B','松葉1','松葉2','松葉3','日吉','材木A','材木B','本町1','本町2']},
  {name:'学年委員',sub:['1年','6年']},
  {name:'市子連',sub:[]},
  {name:'まついちまつり',sub:[]},
  {name:'スリーデーマーチチェックポイント',sub:[]},
];

const CLASSES=['1-1','1-2','2-1','2-2','3-1','3-2','4-1','4-2','5-1','5-2','6-1','6-2','6-3','なかよし'];

let state={role:'',sub:'',childName:'',cls:'',parentName:'',date:'',time:'',work:'',note:''};
let step=0;
const STEPS=['role','child','parent','datetime','work','note'];

function renderStepBar(){
  return '<div class="steps">'+STEPS.map((_,i)=>\`<div class="step\${i<step?' done':i===step?' active':''}"></div>\`).join('')+'</div>';
}

function renderStep(){
  const area=$('step-area');
  if(step===0) area.innerHTML=renderStepBar()+renderRole();
  else if(step===1) area.innerHTML=renderStepBar()+renderChild();
  else if(step===2) area.innerHTML=renderStepBar()+renderParent();
  else if(step===3) area.innerHTML=renderStepBar()+renderDatetime();
  else if(step===4) area.innerHTML=renderStepBar()+renderWork();
  else if(step===5) area.innerHTML=renderStepBar()+renderNote();
  else if(step===6) area.innerHTML=renderConfirm();
  window.scrollTo(0,0);
}

function renderRole(){
  return \`<div class="card">
    <div class="card-head">👋 役職を選んでください</div>
    <div class="role-grid">\${ROLES.map(r=>\`<button class="role-btn\${state.role===r.name?' selected':''}" onclick="selectRole('\${r.name}',\${r.sub.length>0})">\${r.name}</button>\`).join('')}</div>
    \${state.role&&ROLES.find(r=>r.name===state.role)?.sub.length?\`
    <div class="sub-list">\${ROLES.find(r=>r.name===state.role).sub.map(s=>\`<button class="sub-btn\${state.sub===s?' selected':''}" onclick="selectSub('\${s}')">\${s}</button>\`).join('')}</div>\`:''}
  </div>\`;
}
function selectRole(name,hasSub){state.role=name;state.sub=hasSub?'':'';renderStep();if(!hasSub){step++;renderStep();}}
function selectSub(s){state.sub=s;step++;renderStep();}

function renderChild(){
  return \`<div class="card">
    <div class="card-head">👶 お子さんの情報</div>
    <div class="step-label mb10">お子さんの名前</div>
    <input class="inp mb14" id="childInp" value="\${state.childName}" placeholder="例：松山 花子" oninput="state.childName=this.value;checkChildNext()"/>
    <div class="step-label mb10">クラス</div>
    <div class="cls-grid mb16">\${CLASSES.map(c=>\`<button class="cls-btn\${state.cls===c?' selected':''}" onclick="selectCls('\${c}')">\${c}</button>\`).join('')}</div>
    <div style="display:flex;gap:8px">
      <button class="btn btn-ghost" onclick="step--;renderStep()">← 戻る</button>
      <button class="btn btn-green w100" id="nextChild" onclick="goNext()" \${state.childName&&state.cls?'':'disabled'}>次へ →</button>
    </div>
  </div>\`;
}
function selectCls(c){state.cls=c;renderStep();}
function checkChildNext(){$('nextChild')&&($('nextChild').disabled=!(state.childName.trim()&&state.cls));}

function renderParent(){
  return \`<div class="card">
    <div class="card-head">🙋 保護者のお名前</div>
    <div class="step-label mb10">保護者名</div>
    <input class="inp mb16" id="parentInp" value="\${state.parentName}" placeholder="例：松山 太郎" oninput="state.parentName=this.value;checkParentNext()"/>
    <div style="display:flex;gap:8px">
      <button class="btn btn-ghost" onclick="step--;renderStep()">← 戻る</button>
      <button class="btn btn-green w100" id="nextParent" onclick="goNext()" \${state.parentName?'':'disabled'}>次へ →</button>
    </div>
  </div>\`;
}
function checkParentNext(){$('nextParent')&&($('nextParent').disabled=!state.parentName.trim());}

function renderDatetime(){
  const now=new Date();
  const defDate=state.date||(()=>{const d=now;return \`\${d.getFullYear()}-\${String(d.getMonth()+1).padStart(2,'0')}-\${String(d.getDate()).padStart(2,'0')}\`})();
  const defTime=state.time||(()=>{return \`\${String(now.getHours()).padStart(2,'0')}:\${String(now.getMinutes()).padStart(2,'0')}\`})();
  if(!state.date)state.date=defDate;
  if(!state.time)state.time=defTime;
  return \`<div class="card">
    <div class="card-head">📅 日付と時間</div>
    <div class="step-label mb10">日付</div>
    <input class="inp mb14" type="date" id="dateInp" value="\${state.date}" onchange="state.date=this.value"/>
    <div class="step-label mb10">時間</div>
    <input class="inp mb16" type="time" id="timeInp" value="\${state.time}" onchange="state.time=this.value"/>
    <div style="display:flex;gap:8px">
      <button class="btn btn-ghost" onclick="step--;renderStep()">← 戻る</button>
      <button class="btn btn-green w100" onclick="goNext()">次へ →</button>
    </div>
  </div>\`;
}

function renderWork(){
  return \`<div class="card">
    <div class="card-head">📌 どんなことをしましたか？</div>
    <div class="step-label mb10">活動内容（簡潔に）</div>
    <textarea class="textarea mb16" id="workInp" placeholder="例：6月の運営委員会の資料作成、配布" oninput="state.work=this.value;checkWorkNext()">\${state.work}</textarea>
    <div style="display:flex;gap:8px">
      <button class="btn btn-ghost" onclick="step--;renderStep()">← 戻る</button>
      <button class="btn btn-green w100" id="nextWork" onclick="goNext()" \${state.work?'':'disabled'}>次へ →</button>
    </div>
  </div>\`;
}
function checkWorkNext(){$('nextWork')&&($('nextWork').disabled=!state.work.trim());}

function renderNote(){
  return \`<div class="card">
    <div class="card-head">💡 気づき・引き継ぎメモ <span style="font-size:.75rem;color:var(--muted);font-weight:400">（任意）</span></div>
    <div class="step-label mb10">次回の協議・相談事項や引き継ぎ事項があれば</div>
    <textarea class="textarea mb16" id="noteInp" placeholder="例：配布物の数が足りなくなりそう。次回は早めに確認を。" oninput="state.note=this.value">\${state.note}</textarea>
    <div style="display:flex;gap:8px">
      <button class="btn btn-ghost" onclick="step--;renderStep()">← 戻る</button>
      <button class="btn btn-green w100" onclick="goConfirm()">確認画面へ →</button>
    </div>
  </div>\`;
}

function goNext(){step++;renderStep();}
function goConfirm(){step=6;renderStep();}

function renderConfirm(){
  const roleLabel=state.sub?\`\${state.role} / \${state.sub}\`:state.role;
  return \`<div class="card">
    <div class="card-head">✅ 確認してください</div>
    <div class="confirm-row"><span class="confirm-label">役職</span><span class="confirm-val">\${roleLabel}</span></div>
    <div class="confirm-row"><span class="confirm-label">お子さん</span><span class="confirm-val">\${state.childName} (\${state.cls})</span></div>
    <div class="confirm-row"><span class="confirm-label">保護者名</span><span class="confirm-val">\${state.parentName}</span></div>
    <div class="confirm-row"><span class="confirm-label">日時</span><span class="confirm-val">\${state.date} \${state.time}</span></div>
    <div class="confirm-row"><span class="confirm-label">活動内容</span><span class="confirm-val" style="max-width:200px;text-align:right;white-space:pre-wrap">\${state.work}</span></div>
    \${state.note?\`<div class="confirm-row"><span class="confirm-label">気づき</span><span class="confirm-val" style="max-width:200px;text-align:right;white-space:pre-wrap">\${state.note}</span></div>\`:''}
    <div style="display:flex;gap:8px;margin-top:14px">
      <button class="btn btn-ghost" onclick="step=5;renderStep()">← 戻る</button>
      <button class="btn btn-green w100" onclick="submitRecord()">💾 送信する</button>
    </div>
  </div>\`;
}

async function submitRecord(){
  const record={
    _id:Date.now().toString(36)+Math.random().toString(36).slice(2,6),
    role:state.sub?\`\${state.role} / \${state.sub}\`:state.role,
    childName:state.childName,
    cls:state.cls,
    parentName:state.parentName,
    date:state.date,
    time:state.time,
    work:state.work,
    note:state.note,
    createdAt:new Date().toISOString(),
  };
  try{
    const res=await api.post('/records',record);
    if(res.ok){
      state={role:'',sub:'',childName:'',cls:'',parentName:'',date:'',time:'',work:'',note:''};
      step=0;
      $('step-area').innerHTML=\`<div class="card" style="text-align:center;padding:36px 20px">
        <div style="font-size:2.5rem;margin-bottom:12px">✅</div>
        <div style="font-size:1rem;font-weight:700;color:var(--forest);margin-bottom:8px">記録しました！</div>
        <div style="font-size:.84rem;color:var(--muted);margin-bottom:20px">ありがとうございました</div>
        <button class="btn btn-green" onclick="step=0;renderStep()">続けて記録する</button>
      </div>\`;
    }else{alert('送信に失敗しました');}
  }catch(e){alert('通信エラー: '+e.message);}
}

window.onload=()=>renderStep();
</script>
</body>
</html>
`;

// ── 運動会 本部腕章 貸出・返却 ──
async function handleArmband(request, env, url) {
  const KV = env.HAIYO_KV;
  const event = (url.searchParams.get('event') || 'undokai').replace(/[^\w-]/g, '').slice(0, 40) || 'undokai';
  const prefix = `armband:${event}:`;
  const json = (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });

  // 一覧取得：1件＝1キー、中身はメタデータに保存（同時書き込みでも消えない）
  if (request.method === 'GET') {
    const out = [];
    let cursor;
    do {
      const res = await KV.list({ prefix, cursor });
      for (const k of res.keys) if (k.metadata) out.push(k.metadata);
      cursor = res.list_complete ? null : res.cursor;
    } while (cursor);
    out.sort((a, b) => a.ts - b.ts);
    return json(out);
  }

  // 登録（idは端末側で発行 → 再送しても二重登録にならない）
  if (request.method === 'POST') {
    let b;
    try { b = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
    const s = (v, n) => String(v ?? '').trim().slice(0, n);
    const rec = {
      id: s(b.id, 30).replace(/[^\w-]/g, ''),
      type: b.type === 'return' ? 'return' : 'lend',
      role: s(b.role, 30),
      cls: s(b.cls, 10),
      name: s(b.name, 40),
      ts: Number(b.ts) || Date.now(),
    };
    if (!rec.id || !rec.role || !rec.name) return json({ error: 'missing fields' }, 400);
    await KV.put(prefix + rec.id, '1', { metadata: rec });
    return json(rec, 201);
  }

  // 削除（管理画面の「削除」ボタン）
  if (request.method === 'DELETE') {
    const id = (url.searchParams.get('id') || '').replace(/[^\w-]/g, '');
    if (!id) return json({ error: 'missing id' }, 400);
    await KV.delete(prefix + id);
    return json({ ok: true });
  }

  return json({ error: 'method not allowed' }, 405);
}


// ── 授業参観 駐車場の利用希望（1人1回・日ごとの台数上限つき） ──
// GET    /api/parking?event=X[&mine=ID]   → { days(残数つき), mine }  ※名簿は返さない
// GET    /api/parking?event=X&key=K       → { days, records }        ※ホスト用（名簿あり）
// POST   /api/parking?event=X             → 登録（重複・満車は 409）
// DELETE /api/parking?event=X&id=Y        → 取消（本人はID、ホストはkeyつき）
// PUT    /api/parking/config?event=X&key=K → 台数の変更（ホストのみ）
// ホスト用キー：Cloudflareの環境変数 PARKING_ADMIN_KEY（未設定なら下の初期値）
const PARKING_DEFAULT_KEY = 'matsuichi-host';
const PARKING_DEFAULT_DAYS = [
  { id: 'd1', label: '11/17(火)', grades: '2年・5年・なかよし', cap: 8 },
  { id: 'd2', label: '11/18(水)', grades: '3年・4年', cap: 8 },
  { id: 'd3', label: '11/20(金)', grades: '1年・6年', cap: 8 },
];
async function handleParking(request, env, url) {
  const KV = env.HAIYO_KV;
  const event = (url.searchParams.get('event') || '2gakki').replace(/[^\w-]/g, '').slice(0, 40) || '2gakki';
  const prefix = `parking:${event}:`;
  const cfgKey = `parkingcfg:${event}`;
  const json = (data, status = 200) => new Response(JSON.stringify(data), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
  const norm = v => String(v || '').replace(/[\s　]/g, '');
  const isHost = (url.searchParams.get('key') || '') === (env.PARKING_ADMIN_KEY || PARKING_DEFAULT_KEY);
  const getDays = async () => (await KV.get(cfgKey, 'json')) || PARKING_DEFAULT_DAYS;
  const listAll = async () => {
    const out = [];
    let cursor;
    do {
      const res = await KV.list({ prefix, cursor });
      for (const k of res.keys) if (k.metadata) out.push(k.metadata);
      cursor = res.list_complete ? null : res.cursor;
    } while (cursor);
    return out.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
  };

  try {
    if (url.pathname === '/api/parking/config' && request.method === 'PUT') {
      if (!isHost) return json({ error: 'forbidden' }, 403);
      const b = await request.json();
      if (!Array.isArray(b.days) || !b.days.length) return json({ error: 'bad days' }, 400);
      const days = b.days.slice(0, 10).map((d, i) => ({
        id: String(d.id || 'd' + (i + 1)).replace(/[^\w-]/g, '').slice(0, 10),
        label: String(d.label || '').slice(0, 30),
        grades: String(d.grades || '').slice(0, 40),
        cap: Math.max(0, Math.min(200, parseInt(d.cap, 10) || 0)),
      }));
      await KV.put(cfgKey, JSON.stringify(days));
      return json({ days });
    }
    if (url.pathname !== '/api/parking') return json({ error: 'not found' }, 404);

    if (request.method === 'GET') {
      const [days, records] = await Promise.all([getDays(), listAll()]);
      if (isHost) return json({ host: true, days, records });
      const mineId = (url.searchParams.get('mine') || '').replace(/[^\w-]/g, '');
      return json({
        host: false,
        days: days.map(d => ({ ...d, used: records.filter(r => r.day === d.id).length })),
        mine: mineId ? (records.find(r => r.id === mineId) || null) : null,
      });
    }

    if (request.method === 'POST') {
      const b = await request.json();
      const s = (v, n) => String(v ?? '').trim().slice(0, n);
      const rec = {
        id: s(b.id, 30).replace(/[^\w-]/g, ''),
        day: s(b.day, 10),
        role: s(b.role, 30),
        cls: s(b.cls, 10),
        name: s(b.name, 40),
        car: s(b.car, 20),
        ts: Date.now(),
      };
      if (!rec.id || !rec.day || !rec.role || !rec.name) return json({ error: 'missing fields' }, 400);
      const days = await getDays();
      const day = days.find(d => d.id === rec.day);
      if (!day) return json({ error: 'bad day' }, 400);

      let all = await listAll();
      if (all.some(r => r.id === rec.id)) return json(all.find(r => r.id === rec.id), 200); // 再送
      const dup = all.find(r => norm(r.name) === norm(rec.name));
      if (dup) return json({ error: 'dup', day: dup.day }, 409);
      if (all.filter(r => r.day === rec.day).length >= day.cap) return json({ error: 'full' }, 409);

      await KV.put(prefix + rec.id, '1', { metadata: rec });

      // 同時登録の後始末：先着順で上限・重複を超えたら自分の分を取り消す
      all = await listAll();
      if (!all.some(r => r.id === rec.id)) all.push(rec);
      all.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
      const sameName = all.filter(r => norm(r.name) === norm(rec.name));
      if (sameName[0].id !== rec.id) {
        await KV.delete(prefix + rec.id);
        return json({ error: 'dup', day: sameName[0].day }, 409);
      }
      const sameDay = all.filter(r => r.day === rec.day);
      if (sameDay.findIndex(r => r.id === rec.id) >= day.cap) {
        await KV.delete(prefix + rec.id);
        return json({ error: 'full' }, 409);
      }
      return json(rec, 201);
    }

    if (request.method === 'DELETE') {
      const id = (url.searchParams.get('id') || '').replace(/[^\w-]/g, '');
      if (!id) return json({ error: 'missing id' }, 400);
      await KV.delete(prefix + id);
      return json({ ok: true });
    }
    return json({ error: 'method not allowed' }, 405);
  } catch (e) {
    return json({ error: String(e && e.message || e) }, 500);
  }
}
