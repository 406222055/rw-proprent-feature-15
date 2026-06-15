import http from 'node:http';
import { readFile, writeFile, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const frontendRoot = path.join(projectRoot, 'frontend');
const dataFile = path.join(__dirname, 'data.json');
const port = Number(process.env.PORT || 4321);

const damageRatios = {
  none: 0,
  minor: 0.1,
  moderate: 0.35,
  severe: 0.7,
  lost: 1
};

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.csv': 'text/csv; charset=utf-8'
};

const csvHeaders = [
  'code',
  'name',
  'category',
  'replacementValue',
  'dailyRate',
  'deposit',
  'stockTotal',
  'conditionNote'
];

const csvHeaderLabels = {
  code: '编号',
  name: '名称',
  category: '分类',
  replacementValue: '替换价',
  dailyRate: '日租金',
  deposit: '押金',
  stockTotal: '库存数量',
  conditionNote: '成色备注'
};

async function readStore() {
  const text = await readFile(dataFile, 'utf8');
  return JSON.parse(text);
}

async function writeStore(store) {
  await writeFile(dataFile, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function badRequest(message, details = {}) {
  const error = new Error(message);
  error.statusCode = 400;
  error.details = details;
  return error;
}

function notFound(message) {
  const error = new Error(message);
  error.statusCode = 404;
  return error;
}

function makeId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function toNumber(value, fieldName) {
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue) || numberValue < 0) {
    throw badRequest(`${fieldName} 必须是非负数字`);
  }
  return Math.round(numberValue);
}

function daysBetween(startDate, endDate) {
  const start = new Date(`${startDate}T00:00:00`);
  const end = new Date(`${endDate}T00:00:00`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
    throw badRequest('租期日期不正确');
  }
  return Math.max(1, Math.floor((end - start) / 86400000) + 1);
}

function requireText(payload, fieldName) {
  const value = String(payload[fieldName] || '').trim();
  if (!value) {
    throw badRequest(`${fieldName} 不能为空`);
  }
  return value;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  if (!body) {
    return {};
  }
  try {
    return JSON.parse(body);
  } catch {
    throw badRequest('请求体必须是 JSON');
  }
}

function enrichRental(rental, props) {
  return {
    ...rental,
    items: rental.items.map((item) => ({
      ...item,
      prop: props.find((prop) => prop.id === item.propId) || null
    }))
  };
}

function getSummary(store) {
  const activeRentals = store.rentals.filter((rental) => rental.status === 'rented');
  const returnedRentals = store.rentals.filter((rental) => rental.status === 'returned');
  const pendingCompensations = store.rentals
    .filter((rental) => rental.status === 'returned' && rental.compensationTotal > rental.paidTotal)
    .reduce((sum, rental) => sum + rental.compensationTotal - rental.paidTotal, 0);

  return {
    propCount: store.props.length,
    availableUnits: store.props.reduce((sum, prop) => sum + prop.stockAvailable, 0),
    activeRentalCount: activeRentals.length,
    returnedRentalCount: returnedRentals.length,
    rentReceivable: store.rentals.reduce((sum, rental) => sum + rental.rentTotal, 0),
    depositHeld: activeRentals.reduce((sum, rental) => sum + rental.depositTotal, 0),
    compensationReceivable: pendingCompensations
  };
}

function parseCsvLine(line) {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        result.push(current);
        current = '';
      } else {
        current += ch;
      }
    }
  }
  result.push(current);
  return result;
}

function parseCsv(text) {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n').filter((line) => line.trim().length > 0);
  if (!lines.length) {
    return { headers: [], rows: [] };
  }
  const headers = parseCsvLine(lines[0]).map((h) => h.trim());
  const rows = lines.slice(1).map((line) => {
    const values = parseCsvLine(line);
    const obj = {};
    headers.forEach((header, index) => {
      obj[header] = (values[index] || '').trim();
    });
    return obj;
  });
  return { headers, rows };
}

function parseMultipart(body, boundary) {
  const parts = [];
  const boundaryBuffer = Buffer.from(`--${boundary}`);
  const endBoundary = Buffer.from(`--${boundary}--`);

  let start = 0;
  while (start < body.length) {
    const boundaryIdx = body.indexOf(boundaryBuffer, start);
    if (boundaryIdx === -1) break;
    const nextBoundaryIdx = body.indexOf(boundaryBuffer, boundaryIdx + boundaryBuffer.length);
    if (nextBoundaryIdx === -1) break;

    const partStart = boundaryIdx + boundaryBuffer.length + 2;
    const partEnd = nextBoundaryIdx - 2;

    const part = body.slice(partStart, partEnd);
    const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
    if (headerEnd === -1) {
      start = nextBoundaryIdx;
      continue;
    }

    const headerText = part.slice(0, headerEnd).toString('utf8');
    const content = part.slice(headerEnd + 4);

    const dispositionMatch = headerText.match(/Content-Disposition:\s*form-data;\s*(.*)/i);
    const disposition = {};
    if (dispositionMatch) {
      const params = dispositionMatch[1].split(';').map((s) => s.trim());
      for (const param of params) {
        const eqIdx = param.indexOf('=');
        if (eqIdx !== -1) {
          const key = param.slice(0, eqIdx).trim().toLowerCase();
          let value = param.slice(eqIdx + 1).trim();
          if (value.startsWith('"') && value.endsWith('"')) {
            value = value.slice(1, -1);
          }
          disposition[key] = value;
        }
      }
    }

    const contentTypeMatch = headerText.match(/Content-Type:\s*([^\r\n]+)/i);

    parts.push({
      name: disposition.name,
      filename: disposition.filename,
      contentType: contentTypeMatch ? contentTypeMatch[1].trim() : null,
      content
    });

    start = nextBoundaryIdx;

    if (body.slice(nextBoundaryIdx, nextBoundaryIdx + endBoundary.length).equals(endBoundary)) {
      break;
    }
  }

  return parts;
}

async function readMultipartBody(req) {
  const contentType = req.headers['content-type'] || '';
  const boundaryMatch = contentType.match(/boundary=(.+)/);
  if (!boundaryMatch) {
    throw badRequest('请求必须包含 multipart/form-data 边界');
  }
  const boundary = boundaryMatch[1].trim();

  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  return parseMultipart(body, boundary);
}

function validatePropRow(row, index, existingCodes) {
  const errors = [];
  const lineNumber = index + 2;

  for (const field of ['code', 'name', 'category', 'replacementValue', 'dailyRate', 'deposit', 'stockTotal']) {
    if (!row[field] || !String(row[field]).trim()) {
      errors.push(`${csvHeaderLabels[field] || field}不能为空`);
    }
  }

  if (errors.length) {
    return { valid: false, lineNumber, errors, data: null };
  }

  const code = String(row.code).trim();
  const name = String(row.name).trim();
  const category = String(row.category).trim();

  if (existingCodes.has(code)) {
    errors.push('编号已存在');
  }
  existingCodes.add(code);

  const numericFields = ['replacementValue', 'dailyRate', 'deposit', 'stockTotal'];
  const numericValues = {};
  for (const field of numericFields) {
    const num = Number(row[field]);
    if (!Number.isFinite(num) || num < 0) {
      errors.push(`${csvHeaderLabels[field] || field}必须是非负数字`);
    } else {
      numericValues[field] = Math.round(num);
    }
  }

  if (numericValues.stockTotal !== undefined && numericValues.stockTotal <= 0) {
    errors.push('库存数量必须大于 0');
  }

  if (errors.length) {
    return { valid: false, lineNumber, errors, data: null };
  }

  return {
    valid: true,
    lineNumber,
    errors: [],
    data: {
      code,
      name,
      category,
      replacementValue: numericValues.replacementValue,
      dailyRate: numericValues.dailyRate,
      deposit: numericValues.deposit,
      stockTotal: numericValues.stockTotal,
      conditionNote: String(row.conditionNote || '').trim()
    }
  };
}

function createPropFromImport(store, data) {
  const prop = {
    id: makeId('prop'),
    code: data.code,
    name: data.name,
    category: data.category,
    replacementValue: data.replacementValue,
    dailyRate: data.dailyRate,
    deposit: data.deposit,
    stockTotal: data.stockTotal,
    stockAvailable: data.stockTotal,
    conditionNote: data.conditionNote,
    status: 'available',
    createdAt: new Date().toISOString()
  };
  store.props.unshift(prop);
  return prop;
}

function createProp(store, payload) {
  const prop = {
    id: makeId('prop'),
    code: requireText(payload, 'code'),
    name: requireText(payload, 'name'),
    category: requireText(payload, 'category'),
    replacementValue: toNumber(payload.replacementValue, 'replacementValue'),
    dailyRate: toNumber(payload.dailyRate, 'dailyRate'),
    deposit: toNumber(payload.deposit, 'deposit'),
    stockTotal: toNumber(payload.stockTotal, 'stockTotal'),
    stockAvailable: toNumber(payload.stockTotal, 'stockTotal'),
    conditionNote: String(payload.conditionNote || '').trim(),
    status: 'available',
    createdAt: new Date().toISOString()
  };

  if (store.props.some((item) => item.code === prop.code)) {
    throw badRequest('道具编号已存在');
  }
  if (prop.stockTotal <= 0) {
    throw badRequest('库存数量必须大于 0');
  }

  store.props.unshift(prop);
  return prop;
}

function createRental(store, payload) {
  const days = daysBetween(payload.startDate, payload.endDate);
  const requestItems = Array.isArray(payload.items) ? payload.items : [];
  if (!requestItems.length) {
    throw badRequest('至少选择一个道具');
  }

  const rental = {
    id: makeId('rental'),
    orderNo: `RO${new Date().toISOString().slice(0, 10).replaceAll('-', '')}${String(store.rentals.length + 1).padStart(3, '0')}`,
    crewName: requireText(payload, 'crewName'),
    contactName: requireText(payload, 'contactName'),
    contactPhone: requireText(payload, 'contactPhone'),
    sceneName: requireText(payload, 'sceneName'),
    startDate: requireText(payload, 'startDate'),
    endDate: requireText(payload, 'endDate'),
    status: 'rented',
    rentTotal: 0,
    depositTotal: 0,
    compensationTotal: 0,
    paidTotal: 0,
    note: String(payload.note || '').trim(),
    createdAt: new Date().toISOString(),
    returnedAt: null,
    items: []
  };

  for (const requestItem of requestItems) {
    const prop = store.props.find((item) => item.id === requestItem.propId);
    if (!prop) {
      throw notFound('道具不存在');
    }
    const quantity = toNumber(requestItem.quantity, 'quantity');
    if (quantity <= 0) {
      throw badRequest('租借数量必须大于 0');
    }
    if (prop.stockAvailable < quantity) {
      throw badRequest(`${prop.name} 可租库存不足`, { propId: prop.id });
    }

    const rentAmount = prop.dailyRate * quantity * days;
    const depositAmount = prop.deposit * quantity;
    prop.stockAvailable -= quantity;
    prop.status = prop.stockAvailable > 0 ? 'available' : 'rented_out';

    rental.rentTotal += rentAmount;
    rental.depositTotal += depositAmount;
    rental.items.push({
      id: makeId('item'),
      propId: prop.id,
      propName: prop.name,
      quantity,
      dailyRate: prop.dailyRate,
      deposit: prop.deposit,
      days,
      rentAmount,
      depositAmount,
      returnCondition: '',
      damageLevel: 'none',
      compensationAmount: 0
    });
  }

  store.rentals.unshift(rental);
  return rental;
}

function returnRental(store, rentalId, payload) {
  const rental = store.rentals.find((item) => item.id === rentalId);
  if (!rental) {
    throw notFound('租赁单不存在');
  }
  if (rental.status !== 'rented') {
    throw badRequest('只有租借中的订单可以归还');
  }

  const returns = Array.isArray(payload.items) ? payload.items : [];
  let compensationTotal = 0;

  rental.items = rental.items.map((item) => {
    const prop = store.props.find((current) => current.id === item.propId);
    const input = returns.find((current) => current.itemId === item.id) || {};
    const damageLevel = damageRatios[input.damageLevel] === undefined ? 'none' : input.damageLevel;
    const baseValue = prop?.replacementValue || item.deposit;
    const compensationAmount = Math.min(
      item.depositAmount,
      Math.round(baseValue * item.quantity * damageRatios[damageLevel])
    );
    compensationTotal += compensationAmount;

    if (prop) {
      prop.stockAvailable += item.quantity;
      prop.stockAvailable = Math.min(prop.stockAvailable, prop.stockTotal);
      prop.status = prop.stockAvailable > 0 ? 'available' : 'rented_out';
      if (String(input.returnCondition || '').trim()) {
        prop.conditionNote = String(input.returnCondition).trim();
      }
    }

    return {
      ...item,
      damageLevel,
      compensationAmount,
      returnCondition: String(input.returnCondition || '').trim()
    };
  });

  rental.status = 'returned';
  rental.compensationTotal = compensationTotal;
  rental.paidTotal = toNumber(payload.paidTotal || 0, 'paidTotal');
  rental.returnedAt = new Date().toISOString();
  return rental;
}

async function handleApi(req, res, pathname) {
  const store = await readStore();
  const method = req.method || 'GET';

  if (method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, name: 'rw-proprent' });
  }
  if (method === 'GET' && pathname === '/api/summary') {
    return sendJson(res, 200, getSummary(store));
  }
  if (method === 'GET' && pathname === '/api/props/template') {
    const headerRow = csvHeaders.map((h) => csvHeaderLabels[h]).join(',');
    const sampleRow = csvHeaders.map((h) => {
      const samples = {
        code: 'P-SET-001',
        name: '霓虹招牌',
        category: '场景陈设',
        replacementValue: '1200',
        dailyRate: '80',
        deposit: '300',
        stockTotal: '5',
        conditionNote: '玻璃材质，小心轻放'
      };
      return samples[h] || '';
    }).join(',');
    const csvContent = `${headerRow}\n${sampleRow}\n`;
    const bom = '\uFEFF';
    const content = Buffer.from(bom + csvContent, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="props_template.csv"',
      'Content-Length': content.length
    });
    res.end(content);
    return;
  }
  if (method === 'GET' && pathname === '/api/props') {
    return sendJson(res, 200, store.props);
  }
  if (method === 'POST' && pathname === '/api/props/import') {
    const parts = await readMultipartBody(req);
    const filePart = parts.find((p) => p.name === 'file');
    if (!filePart) {
      throw badRequest('未找到上传文件');
    }
    const csvText = filePart.content.toString('utf8').replace(/^\uFEFF/, '');
    const { headers, rows } = parseCsv(csvText);

    if (!rows.length) {
      throw badRequest('CSV 文件为空或格式不正确');
    }

    const requiredHeaders = ['code', 'name', 'category', 'replacementValue', 'dailyRate', 'deposit', 'stockTotal'];
    const labelToKey = {};
    for (const [key, label] of Object.entries(csvHeaderLabels)) {
      labelToKey[label] = key;
    }

    const normalizedRows = rows.map((row) => {
      const normalized = {};
      for (const [key, value] of Object.entries(row)) {
        const mappedKey = labelToKey[key] || key;
        normalized[mappedKey] = value;
      }
      return normalized;
    });

    const existingCodes = new Set(store.props.map((p) => p.code));
    const validationResults = normalizedRows.map((row, index) =>
      validatePropRow(row, index, existingCodes)
    );

    const validResults = validationResults.filter((r) => r.valid);
    const failedResults = validationResults.filter((r) => !r.valid);

    if (validResults.length > 0) {
      for (const result of validResults) {
        createPropFromImport(store, result.data);
      }
      await writeStore(store);
    }

    return sendJson(res, 200, {
      total: validationResults.length,
      success: validResults.length,
      failed: failedResults.length,
      failures: failedResults.map((r) => ({
        line: r.lineNumber,
        errors: r.errors
      }))
    });
  }
  if (method === 'POST' && pathname === '/api/props') {
    const prop = createProp(store, await readBody(req));
    await writeStore(store);
    return sendJson(res, 201, prop);
  }
  if (method === 'GET' && pathname === '/api/rentals') {
    return sendJson(res, 200, store.rentals.map((rental) => enrichRental(rental, store.props)));
  }
  if (method === 'POST' && pathname === '/api/rentals') {
    const rental = createRental(store, await readBody(req));
    await writeStore(store);
    return sendJson(res, 201, enrichRental(rental, store.props));
  }

  const returnMatch = pathname.match(/^\/api\/rentals\/([^/]+)\/return$/);
  if (method === 'POST' && returnMatch) {
    const rental = returnRental(store, returnMatch[1], await readBody(req));
    await writeStore(store);
    return sendJson(res, 200, enrichRental(rental, store.props));
  }

  throw notFound('接口不存在');
}

async function serveStatic(req, res, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.normalize(path.join(frontendRoot, safePath));
  if (!filePath.startsWith(frontendRoot)) {
    throw notFound('文件不存在');
  }

  const info = await stat(filePath).catch(() => null);
  if (!info || !info.isFile()) {
    throw notFound('文件不存在');
  }

  const ext = path.extname(filePath);
  res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
  createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url.pathname);
      return;
    }
    await serveStatic(req, res, decodeURIComponent(url.pathname));
  } catch (error) {
    const statusCode = error.statusCode || 500;
    sendJson(res, statusCode, {
      message: error.message || '服务异常',
      details: error.details || undefined
    });
  }
});

server.listen(port, () => {
  console.log(`rw-proprent is running at http://localhost:${port}`);
});
