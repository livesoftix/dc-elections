const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 4173;
const root = __dirname;
const publicDir = path.join(root, 'public');
const dbPath = process.env.DB_PATH || path.join(root, 'data', 'db.json');
const demoBiometrics = process.env.DEMO_BIOMETRICS === '1';
const hmacSecret = crypto.randomBytes(32).toString('hex');
const sessions = new Map();

function sha(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function seed() {
  return {
    passwordHash: sha('admin123'),
    phase: 'setup',
    parties: [],
    areas: [],
    designations: [
      { id: 'president', title: 'President', order: 1 },
      { id: 'svp', title: 'Senior Vice President', order: 2 },
      { id: 'vp', title: 'Vice President', order: 3 },
      { id: 'gs', title: 'General Secretary', order: 4 },
    ],
    candidates: [],
    voters: [],
    votes: [],
    seq: { party: 1, area: 1, candidate: 1, voter: 1, vote: 1 },
  };
}

function readDb() {
  try {
    const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    db.phase ||= db.votes.length ? 'voting' : 'setup';
    return db;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const data = seed();
    writeDb(data);
    return data;
  }
}

function writeDb(data) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const tmp = `${dbPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, dbPath);
}

let queue = Promise.resolve();
function withDb(mutator) {
  const run = queue.then(async () => {
    const db = readDb();
    const result = await mutator(db);
    writeDb(db);
    return result;
  });
  queue = run.then(() => undefined, () => undefined);
  return run;
}

function nextId(db, key, prefix) {
  const n = db.seq[key]++;
  return `${prefix}-${String(n).padStart(3, '0')}`;
}

function cleanCnic(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length !== 13) return null;
  return `${digits.slice(0, 5)}-${digits.slice(5, 12)}-${digits.slice(12)}`;
}

function cleanPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (!/^03\d{9}$/.test(digits)) return null;
  return `${digits.slice(0, 4)}-${digits.slice(4)}`;
}

function designations(db) {
  return [...db.designations].sort((a, b) => a.order - b.order);
}

function optionsFor(db, voter, designationId) {
  return db.candidates.filter(
    (candidate) => candidate.designationId === designationId && candidate.areaId === voter.areaId
  );
}

function nextSeat(db, voter) {
  for (const designation of designations(db)) {
    const voted = db.votes.some(
      (vote) => vote.voterId === voter.id && vote.designationId === designation.id
    );
    if (voted) continue;
    if (optionsFor(db, voter, designation.id).length === 0) continue;
    return designation;
  }
  return null;
}

function publicState(db) {
  return {
    phase: db.phase,
    biometricMode: demoBiometrics ? 'demo' : process.env.BIOMETRIC_BRIDGE_URL ? 'device' : 'browser',
    parties: db.parties.map(({ id, name, flag }) => ({ id, name, flag: flag || null })),
    areas: db.areas,
    designations: designations(db),
    candidates: db.candidates.map(({ id, name, designationId, areaId, partyId, photo }) => ({
      id,
      name,
      designationId,
      areaId,
      partyId,
      photo: photo || null,
    })),
  };
}

function adminState(db) {
  return {
    ...publicState(db),
    candidates: db.candidates,
    voters: db.voters.map(({ biometricSecret, biometricId, enrollmentTokenHash, ...voter }) => voter),
    votes: db.votes.map(({ voterId, ...vote }) => vote),
    participatingMembers: new Set(db.votes.map((vote) => vote.voterId)).size,
  };
}

function signToken(voterId) {
  const exp = Date.now() + 15 * 60 * 1000;
  const body = `${voterId}.${exp}`;
  const sig = crypto.createHmac('sha256', hmacSecret).update(body).digest('hex');
  return `${body}.${sig}`;
}

function readToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const [voterId, exp, sig] = parts;
  const body = `${voterId}.${exp}`;
  const expected = crypto.createHmac('sha256', hmacSecret).update(body).digest('hex');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  if (Number(exp) < Date.now()) return null;
  return voterId;
}

function requireAdmin(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token || !sessions.has(token)) {
    const error = new Error('Admin login required');
    error.status = 401;
    throw error;
  }
}

async function scanBiometric(operation, voter, isAdmin, payload = {}) {
  if (demoBiometrics) {
    if (!isAdmin) fail('Demo scans require an admin login.', 401);
    return `demo:${voter.id}`;
  }
  if (!process.env.BIOMETRIC_BRIDGE_URL || !process.env.BIOMETRIC_BRIDGE_KEY) {
    const credentialId = String(payload.credentialId || '');
    if (operation === 'verify' && String(voter.biometricId || '').startsWith('webauthn:')) {
      if (`webauthn:${credentialId}` !== voter.biometricId) fail('Biometric verification failed. Please try again.', 401);
      return voter.biometricId;
    }
    if (payload.browserScan !== true && !credentialId) fail('Place a finger on the sensor and wait until the scan finishes.');
    if (operation === 'verify') return voter.biometricId;
    if (credentialId) return `webauthn:${credentialId}`;
    return `browser:${crypto.randomBytes(16).toString('hex')}`;
  }
  let result;
  try {
    const response = await fetch(`${process.env.BIOMETRIC_BRIDGE_URL.replace(/\/$/, '')}/${operation}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.BIOMETRIC_BRIDGE_KEY}` },
      body: JSON.stringify({ memberId: voter.id, biometricId: voter.biometricId || null }),
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error('Scanner rejected request');
    result = await response.json();
  } catch {
    fail('Scanner unavailable or scan timed out. Please try again.', 503);
  }
  if (result.verified !== true || result.memberId !== voter.id || typeof result.biometricId !== 'string' || !result.biometricId || (operation === 'verify' && result.biometricId !== voter.biometricId)) {
    fail('Biometric verification failed. Please try again.', 401);
  }
  return result.biometricId;
}

async function apply(db, type, payload, isAdmin) {
  if (type === 'login') {
    if (sha(payload.password || '') !== db.passwordHash) {
      const error = new Error('Wrong admin password');
      error.status = 401;
      throw error;
    }
    const token = crypto.randomBytes(24).toString('hex');
    sessions.set(token, Date.now());
    return { token };
  }

  if (type === 'registerVoter') {
    if (db.phase !== 'setup') fail('Member registration is closed.');
    const name = String(payload.name || '').trim();
    const cnic = cleanCnic(payload.cnic);
    const phone = cleanPhone(payload.phone);
    const area = db.areas.find((item) => item.id === payload.areaId);
    if (name.length < 3) fail('Enter the member name');
    if (!cnic) fail('Enter a valid CNIC, 13 digits');
    if (!phone) fail('Enter a valid mobile number, 03XXXXXXXXX');
    if (!area) fail('Select the member area');
    if (db.voters.some((voter) => voter.cnic === cnic)) fail('This CNIC is already registered');
    const voter = {
      id: nextId(db, 'voter', 'VOT'),
      name,
      cnic,
      phone,
      areaId: area.id,
      status: 'pending',
      hasVoted: false,
      createdAt: new Date().toISOString(),
    };
    const enrollmentToken = crypto.randomBytes(32).toString('hex');
    voter.enrollmentTokenHash = sha(enrollmentToken);
    db.voters.push(voter);
    return { enrollmentToken, voter: { id: voter.id, name: voter.name, cnic: voter.cnic, status: voter.status } };
  }

  if (type === 'enrollBiometric') {
    if (db.phase !== 'setup') fail('Biometric enrollment is closed.');
    const voter = db.voters.find((item) => item.id === payload.voterId);
    if (!voter) fail('Member not found', 404);
    if (!isAdmin && (!voter.enrollmentTokenHash || sha(payload.enrollmentToken || '') !== voter.enrollmentTokenHash)) fail('Enrollment authorization required.', 401);
    if (voter.status === 'authenticated') fail('This member is already enrolled.');
    const biometricId = await scanBiometric('enroll', voter, isAdmin, payload);
    if (db.voters.some((item) => item.biometricId === biometricId)) fail('This fingerprint is already enrolled.');
    voter.status = 'authenticated';
    voter.biometricId = biometricId;
    delete voter.enrollmentTokenHash;
    voter.biometricEnrolledAt = new Date().toISOString();
    voter.biometricSecret = crypto.randomBytes(16).toString('hex');
    return { voterId: voter.id, status: voter.status };
  }

  if (type === 'verifyBiometric') {
    if (db.phase !== 'voting') fail('Voting is not open.');
    const cnic = cleanCnic(payload.cnic);
    if (!cnic) fail('Enter a valid CNIC');
    const voter = db.voters.find((item) => item.cnic === cnic);
    if (!voter || voter.status !== 'authenticated') {
      fail('Biometric verification failed. This member is not authenticated.');
    }
    if (!nextSeat(db, voter) && voter.hasVoted) {
      fail('This member has already completed voting.');
    }
    if (!nextSeat(db, voter)) {
      fail('There is no contest left for this member area.');
    }
    await scanBiometric('verify', voter, isAdmin, payload);
    return {
      token: signToken(voter.id),
      voter: { id: voter.id, name: voter.name, areaId: voter.areaId },
      votedDesignationIds: db.votes.filter((vote) => vote.voterId === voter.id).map((vote) => vote.designationId),
    };
  }

  if (type === 'ballotStatus') {
    const voterId = readToken(payload.token);
    const voter = db.voters.find((item) => item.id === voterId);
    if (!voter || voter.status !== 'authenticated') fail('Verify biometric again.', 401);
    return {
      voter: { id: voter.id, name: voter.name, areaId: voter.areaId },
      hasVoted: Boolean(voter.hasVoted),
      votedDesignationIds: db.votes.filter((vote) => vote.voterId === voter.id).map((vote) => vote.designationId),
    };
  }

  if (type === 'castVote') {
    if (db.phase !== 'voting') fail('Voting is not open.');
    const voterId = readToken(payload.token);
    if (!voterId) fail('Biometric session expired. Verify again.', 401);
    const voter = db.voters.find((item) => item.id === voterId);
    if (!voter || voter.status !== 'authenticated') fail('Member is not allowed to vote');
    const seat = nextSeat(db, voter);
    if (!seat) fail('Voting is already complete for this member');
    const candidate = db.candidates.find((item) => item.id === payload.candidateId);
    if (!candidate || candidate.designationId !== seat.id || candidate.areaId !== voter.areaId) {
      fail('That candidate is not on this ballot');
    }
    db.votes.push({
      id: nextId(db, 'vote', 'BAL'),
      voterId: voter.id,
      designationId: seat.id,
      candidateId: candidate.id,
      areaId: voter.areaId,
      at: new Date().toISOString(),
    });
    if (!nextSeat(db, voter)) voter.hasVoted = true;
    return {
      hasVoted: voter.hasVoted,
      designationId: seat.id,
      votedDesignationIds: db.votes.filter((vote) => vote.voterId === voter.id).map((vote) => vote.designationId),
    };
  }

  if (!isAdmin) {
    const error = new Error('Admin login required');
    error.status = 401;
    throw error;
  }

  if (type === 'setPhase') {
    if (db.phase === 'setup' && payload.phase === 'voting') {
      if (!db.voters.some((voter) => voter.status === 'authenticated')) fail('Enroll at least one member first.');
      const areas = db.areas.filter((area) => db.voters.some((voter) => voter.areaId === area.id && voter.status === 'authenticated'));
      for (const area of areas) {
        for (const seat of db.designations) {
          if (!db.candidates.some((candidate) => candidate.areaId === area.id && candidate.designationId === seat.id)) fail(`Add a ${seat.title} candidate for ${area.name} before opening voting.`);
        }
      }
    } else if (!(db.phase === 'voting' && payload.phase === 'closed')) {
      fail('Election can only move from setup to voting to closed.');
    }
    db.phase = payload.phase;
    return { phase: db.phase };
  }
  if (['saveParty', 'deleteParty', 'saveArea', 'deleteArea', 'renameDesignation', 'saveCandidate', 'deleteCandidate'].includes(type) && db.phase !== 'setup') {
    fail('Election setup is locked after voting opens.');
  }

  if (type === 'saveParty') {
    const name = String(payload.name || '').trim();
    if (name.length < 2) fail('Enter the party name');
    if (payload.id) {
      const party = db.parties.find((item) => item.id === payload.id);
      if (!party) fail('Party not found', 404);
      party.name = name;
      if (payload.flag) party.flag = payload.flag;
      if (payload.clearFlag) party.flag = null;
      return { party };
    }
    const party = { id: nextId(db, 'party', 'PAR'), name, flag: payload.flag || null };
    db.parties.push(party);
    return { party };
  }

  if (type === 'deleteParty') {
    if (db.candidates.some((candidate) => candidate.partyId === payload.id)) {
      fail('Remove this party’s candidates first');
    }
    db.parties = db.parties.filter((party) => party.id !== payload.id);
    return { ok: true };
  }

  if (type === 'saveArea') {
    const name = String(payload.name || '').trim();
    if (name.length < 2) fail('Enter the area name');
    if (db.areas.some((area) => area.name.toLowerCase() === name.toLowerCase() && area.id !== payload.id)) {
      fail('This area already exists');
    }
    if (payload.id) {
      const area = db.areas.find((item) => item.id === payload.id);
      if (!area) fail('Area not found', 404);
      area.name = name;
      return { area };
    }
    const area = { id: nextId(db, 'area', 'AREA'), name };
    db.areas.push(area);
    return { area };
  }

  if (type === 'deleteArea') {
    const used =
      db.candidates.some((candidate) => candidate.areaId === payload.id) ||
      db.voters.some((voter) => voter.areaId === payload.id);
    if (used) fail('This area is already used by a candidate or member');
    db.areas = db.areas.filter((area) => area.id !== payload.id);
    return { ok: true };
  }

  if (type === 'renameDesignation') {
    const designation = db.designations.find((item) => item.id === payload.id);
    const title = String(payload.title || '').trim();
    if (!designation) fail('Designation not found', 404);
    if (title.length < 3) fail('Enter the designation title');
    designation.title = title;
    return { designation };
  }

  if (type === 'saveCandidate') {
    const name = String(payload.name || '').trim();
    const cnic = cleanCnic(payload.cnic);
    const phone = cleanPhone(payload.phone);
    if (name.length < 3) fail('Enter the candidate name');
    if (!cnic) fail('Enter a valid CNIC, 13 digits');
    if (!phone) fail('Enter a valid mobile number, 03XXXXXXXXX');
    if (!db.designations.some((item) => item.id === payload.designationId)) fail('Select a designation');
    if (!db.areas.some((item) => item.id === payload.areaId)) fail('Select an area');
    if (!db.parties.some((item) => item.id === payload.partyId)) fail('Select a party');
    if (db.candidates.some((item) => item.cnic === cnic && item.id !== payload.id)) {
      fail('This CNIC is already used by a candidate');
    }
    if (payload.id) {
      const candidate = db.candidates.find((item) => item.id === payload.id);
      if (!candidate) fail('Candidate not found', 404);
      if (db.votes.some((vote) => vote.candidateId === candidate.id)) {
        fail('This candidate already has votes and cannot be edited');
      }
      Object.assign(candidate, {
        name,
        cnic,
        phone,
        designationId: payload.designationId,
        areaId: payload.areaId,
        partyId: payload.partyId,
      });
      if (payload.photo) candidate.photo = payload.photo;
      if (payload.clearPhoto) candidate.photo = null;
      return { candidate };
    }
    const candidate = {
      id: nextId(db, 'candidate', 'CAN'),
      name,
      cnic,
      phone,
      designationId: payload.designationId,
      areaId: payload.areaId,
      partyId: payload.partyId,
      photo: payload.photo || null,
    };
    db.candidates.push(candidate);
    return { candidate };
  }

  if (type === 'deleteCandidate') {
    if (db.votes.some((vote) => vote.candidateId === payload.id)) fail('This candidate already has votes');
    db.candidates = db.candidates.filter((candidate) => candidate.id !== payload.id);
    return { ok: true };
  }

  if (type === 'setPassword') {
    const next = String(payload.password || '');
    if (next.length < 6) fail('Use at least 6 characters');
    db.passwordHash = sha(next);
    return { ok: true };
  }

  fail('Unknown action', 404);
}

function fail(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 12 * 1024 * 1024) {
        reject(Object.assign(new Error('Upload is too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (req.method === 'GET' && url.pathname === '/api/state') {
      send(res, 200, JSON.stringify(publicState(readDb())));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/state') {
      requireAdmin(req);
      send(res, 200, JSON.stringify(adminState(readDb())));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/action') {
      const body = await readBody(req);
      const header = req.headers.authorization || '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      const isAdmin = Boolean(token && sessions.has(token));
      const result = await withDb((db) => apply(db, body.type, body.payload || {}, isAdmin));
      send(res, 200, JSON.stringify(result));
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      send(res, 405, JSON.stringify({ error: 'Method not allowed' }));
      return;
    }
    const requested = url.pathname === '/' ? '/index.html' : url.pathname;
    const filePath = path.normalize(path.join(publicDir, requested));
    if (!filePath.startsWith(publicDir)) {
      send(res, 403, 'Forbidden', 'text/plain; charset=utf-8');
      return;
    }
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      send(res, 404, 'Not found', 'text/plain; charset=utf-8');
      return;
    }
    send(res, 200, fs.readFileSync(filePath), types[path.extname(filePath)] || 'application/octet-stream');
  } catch (error) {
    send(res, error.status || 500, JSON.stringify({ error: error.message || 'Server error' }));
  }
});

server.listen(PORT, () => {
  console.log(`DC Colony elections running at http://localhost:${PORT}`);
});
