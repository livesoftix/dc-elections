const app = document.querySelector('#app');
let state = null;
let adminToken = sessionStorage.getItem('dc-admin') || '';
let notice = '';
let error = '';
let busy = false;
let voteToken = sessionStorage.getItem('dc-vote-token') || '';
let voteVoter = JSON.parse(sessionStorage.getItem('dc-vote-voter') || 'null');
let votedDesignationIds = JSON.parse(sessionStorage.getItem('dc-voted-seats') || '[]');
let voteFinished = false;
let pendingEnrollment = JSON.parse(sessionStorage.getItem('dc-enrollment') || 'null');

const routes = ['home', 'register', 'vote', 'admin'];

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

function route() {
  const hash = location.hash.replace('#/', '') || 'home';
  const [page, section] = hash.split('/');
  return { page: routes.includes(page) ? page : 'home', section: section || 'parties' };
}

function partyById(id) { return (state.parties || []).find((party) => party.id === id); }
function areaById(id) { return (state.areas || []).find((area) => area.id === id); }
function designationById(id) { return (state.designations || []).find((item) => item.id === id); }

function candidatePhoto(candidate) {
  return candidate.photo || partyById(candidate.partyId)?.flag || '';
}

async function loadState() {
  const response = await fetch(adminToken ? '/api/admin/state' : '/api/state', {
    headers: adminToken ? { Authorization: `Bearer ${adminToken}` } : {},
  });
  if (response.status === 401) {
    adminToken = '';
    sessionStorage.removeItem('dc-admin');
    state = await fetch('/api/state').then((res) => res.json());
    return;
  }
  state = await response.json();
  if (voteToken) {
    try {
      const ballot = await act('ballotStatus', { token: voteToken });
      rememberVote(ballot);
      if (ballot.hasVoted) { clearVoteSession(); voteFinished = true; }
    } catch (err) {
      clearVoteSession();
      flash('error', err.message);
    }
  }
}

async function act(type, payload, auth = false) {
  const response = await fetch('/api/action', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(auth && adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
    },
    body: JSON.stringify({ type, payload }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function flash(kind, message) {
  error = kind === 'error' ? message : '';
  notice = kind === 'ok' ? message : '';
}

async function refresh(message) {
  if (message) flash('ok', message);
  await loadState();
  render();
}

function readImage(file, kind) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    const url = URL.createObjectURL(file);
    image.onload = () => {
      const max = kind === 'flag' ? 640 : 480;
      const scale = Math.min(1, max / Math.max(image.width, image.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL(kind === 'flag' ? 'image/png' : 'image/jpeg', 0.72));
    };
    image.onerror = () => reject(new Error('Could not read that image'));
    image.src = url;
  });
}

function shell(content) {
  const { page } = route();
  return `
    <div class="shell">
      <header class="topbar">
        <a class="brand" href="#/">
          <div class="seal">DC</div>
          <div>
            <h1>DC Colony Gujranwala</h1>
            <p>انتخابات</p>
          </div>
        </a>
        <nav class="nav">
          <a href="#/register" class="${page === 'register' ? 'active' : ''}">Member registration</a>
          <a href="#/vote" class="${page === 'vote' ? 'active' : ''}">Cast vote</a>
          <a href="#/admin/parties" class="${page === 'admin' ? 'active' : ''}">Admin</a>
        </nav>
      </header>
      <p class="status-banner phase-${esc(state?.phase || 'setup')}">Election is ${esc(state?.phase || 'setup')}</p>
      ${content}
    </div>`;
}

function homeView() {
  return shell(`
    <section class="hero">
      <div class="panel">
        <p class="kicker">Colony election</p>
        <h2>One member. One forward ballot.</h2>
        <p class="lede">Parties register first. Candidates stand by designation and area. Members enroll with a biometric scan, then vote President through General Secretary without going back.</p>
        <p class="urdu">پہلے پارٹی، پھر امیدوار، پھر ممبر کی بائیومیٹرک رجسٹریشن، پھر ووٹ۔</p>
        <div class="actions">
          <a class="btn" href="#/register">Register to vote</a>
          <a class="ghost" href="#/vote">Verify biometric and vote</a>
        </div>
      </div>
      <div class="panel steps">
        ${[
          ['1', 'Party', 'ID, name, and flag'],
          ['2', 'Designation', 'President to General Secretary'],
          ['3', 'Candidate', 'Name, CNIC, phone, area, party picture'],
          ['4', 'Member', 'Identity plus biometric enrollment'],
          ['5', 'Ballot', 'Tap a card to vote. No submit, no back.'],
        ].map(([n, title, copy]) => `<div class="step"><div class="num">${n}</div><div><strong>${title}</strong><span>${copy}</span></div></div>`).join('')}
      </div>
    </section>`);
}

function field(label, name, value = '', attrs = '') {
  return `<label>${esc(label)}<input name="${esc(name)}" value="${esc(value)}" ${attrs} /></label>`;
}

function selectField(label, name, options, selected) {
  return `<label>${esc(label)}<select name="${esc(name)}">${options.map((option) => `<option value="${esc(option.id)}" ${option.id === selected ? 'selected' : ''}>${esc(option.label)}</option>`).join('')}</select></label>`;
}

function alerts() {
  return `${error ? `<p class="error">${esc(error)}</p>` : ''}${notice ? `<p class="ok">${esc(notice)}</p>` : ''}`;
}

function registerView() {
  const areas = state.areas || [];
  if (state.phase !== 'setup') return shell('<div class="panel"><h2>Registration closed</h2><p>The election setup is complete.</p></div>');
  return shell(`
    <div class="section-head"><div><p class="kicker">Step ${pendingEnrollment ? '2 of 2' : '1 of 2'}</p><h2>${pendingEnrollment ? 'Scan finger' : 'Member registration'}</h2></div></div>
    <div class="progress steps-bar"><span class="done"></span><span class="${pendingEnrollment ? 'on' : ''}"></span></div>
    ${alerts()}
    ${areas.length ? `
      <form class="panel form" id="register-form" ${pendingEnrollment ? 'hidden' : ''}>
        ${field('Full name', 'name', '', 'required')}
        ${field('CNIC', 'cnic', '', 'inputmode="numeric" placeholder="35202-1234567-1" required')}
        ${field('Phone', 'phone', '', 'inputmode="tel" placeholder="0300-1234567" required')}
        ${selectField('Area', 'areaId', areas.map((area) => ({ id: area.id, label: area.name })))}
        <button class="btn" type="submit">Continue to biometric</button>
      </form>` : `<div class="panel"><p>An admin needs to add at least one area before members can register.</p></div>`}
    <form class="panel form scan-panel" id="enroll-form" ${pendingEnrollment ? '' : 'hidden'}>
      <div class="scan-ring" aria-hidden="true"></div>
      <h3>Biometric enrollment</h3>
      <p class="note">${state.biometricMode === 'demo' ? 'DEMO: this simulates a scan and requires admin login.' : 'Press Scan finger once. The member becomes authenticated when the scan finishes.'}</p>
      <button class="sensor" id="enroll-sensor" type="button">Scan finger</button>
      <p id="enroll-status" class="note" role="status">Ready to scan.</p>
      <input type="hidden" name="voterId" value="${esc(pendingEnrollment?.voterId || '')}" />
    </form>`);
}

function voteView() {
  if (voteFinished) {
    return `<section class="sensor-screen"><div class="panel sensor-card"><p class="kicker">Complete</p><h2>Vote recorded</h2><p>This ballot is finished. Earlier designations stay locked.</p><a class="ghost" href="#/">Leave the desk</a></div></section>`;
  }
  if (state.phase !== 'voting') return shell('<div class="panel"><h2>Voting is not open</h2><p>The election office controls when polling starts and ends.</p></div>');
  if (voteToken && voteVoter) return ballotView();
  return `
    <section class="sensor-screen">
      <form class="panel sensor-card" id="verify-form">
        <p class="kicker">Voting desk</p>
        <h2>Verify biometric</h2>
        <p class="urdu">پہلے بائیومیٹرک تصدیق</p>
        ${alerts()}
        ${field('CNIC', 'cnic', '', 'inputmode="numeric" placeholder="35202-1234567-1" required')}
        <button class="sensor" id="verify-sensor" type="button">Scan finger</button>
        <p class="note">Enter the CNIC, tap the sensor, and keep your finger there until the scan finishes. ${state.biometricMode === 'demo' ? 'DEMO scan: no fingerprint is verified; admin login required.' : 'A finished scan opens the ballot.'}</p>
      </form>
    </section>`;
}

function nextBallot() {
  const voter = voteVoter;
  if (!voter) return null;
  for (const designation of state.designations || []) {
    if (votedDesignationIds.includes(designation.id)) continue;
    const options = (state.candidates || []).filter(
      (candidate) => candidate.designationId === designation.id && candidate.areaId === voter.areaId
    );
    if (!options.length) continue;
    return { designation, options, voter };
  }
  return { done: true, voter };
}

function ballotView() {
  const ballot = nextBallot();
  if (!ballot) {
    return `<section class="sensor-screen"><div class="panel sensor-card"><p class="error">Biometric session could not be matched. Verify again.</p><a class="btn" href="#/vote">Back to verification</a></div></section>`;
  }
  if (ballot.done) {
    return `<section class="sensor-screen"><div class="panel sensor-card"><p class="kicker">Complete</p><h2>Vote recorded</h2><p>This ballot is finished. The desk cannot return to an earlier designation.</p><a class="ghost" href="#/">Leave the desk</a></div></section>`;
  }
  const index = state.designations.findIndex((item) => item.id === ballot.designation.id);
  return `
    <section class="vote-wrap">
      <p class="kicker">${esc(areaById(ballot.voter.areaId)?.name || 'Area')} · seat ${index + 1} of ${state.designations.length}</p>
      <h2>${esc(ballot.designation.title)}</h2>
      <p class="note">Tap a card to cast this vote. The ballot moves forward and does not go back.</p>
      <div class="progress" aria-hidden="true">${state.designations.map((item, itemIndex) => `<span class="${itemIndex < index ? 'done' : ''} ${itemIndex === index ? 'on' : ''}"></span>`).join('')}</div>
      <ol class="seat-names">${state.designations.map((item, itemIndex) => `<li class="${itemIndex < index ? 'done' : ''} ${itemIndex === index ? 'on' : ''}">${esc(item.title)}</li>`).join('')}</ol>
      ${alerts()}
      <div class="ballot-grid">
        ${ballot.options.map((candidate) => {
          const photo = candidatePhoto(candidate);
          const party = partyById(candidate.partyId);
          return `<button class="ballot-card" type="button" data-vote="${esc(candidate.id)}">
            ${photo ? `<img src="${photo}" alt="" />` : `<div class="avatar round"></div>`}
            <strong>${esc(candidate.name)}</strong>
            <em>${esc(party?.name || '')}</em>
          </button>`;
        }).join('')}
      </div>
    </section>`;
}

function adminLogin() {
  return shell(`
    <form class="panel form" id="login-form" style="max-width:420px">
      <p class="kicker">Election office</p>
      <h2>Admin</h2>
      ${alerts()}
      ${field('Password', 'password', '', 'type="password" required')}
      <button class="btn" type="submit">Open office</button>
      <p class="note">First password is admin123. Change it from Settings after login.</p>
    </form>`);
}

function adminView() {
  if (!adminToken) return adminLogin();
  const section = route().section;
  const links = ['parties', 'designations', 'areas', 'candidates', 'members', 'report', 'settings'];
  return shell(`
    <div class="layout">
      <aside class="side">
        ${links.map((link) => `<a href="#/admin/${link}" class="${section === link ? 'active' : ''}">${link[0].toUpperCase()}${link.slice(1)}</a>`).join('')}
        <button class="ghost" id="logout" type="button">Log out</button>
      </aside>
      <section>${alerts()}${adminSection(section)}</section>
    </div>`);
}

function adminSection(section) {
  if (section === 'parties') return partiesAdmin();
  if (section === 'designations') return designationsAdmin();
  if (section === 'areas') return areasAdmin();
  if (section === 'candidates') return candidatesAdmin();
  if (section === 'members') return membersAdmin();
  if (section === 'settings') return settingsAdmin();
  return reportAdmin();
}

function partiesAdmin() {
  return `
    <div class="section-head"><div><p class="kicker">First step</p><h2>Parties</h2></div></div>
    <form class="card form-card form" id="party-form">
      <input type="hidden" name="partyId" />
      ${field('Party name', 'name', '', 'required')}
      <label>Flag<input type="file" name="flag" accept="image/*" /></label>
      <p class="note">Party ID is issued automatically. The flag is fetched onto that party’s candidates.</p>
      <div class="preview" id="flag-preview"><span>Flag preview</span></div>
      <button class="btn" type="button" id="save-party">Save party</button>
    </form>
    <div class="grid">
      ${(state.parties || []).map((party) => `
        <article class="card">
          ${party.flag ? `<img class="flag" src="${party.flag}" alt="" />` : `<div class="flag"></div>`}
          <h3>${esc(party.name)}</h3>
          <p class="meta">${esc(party.id)}</p>
          <div class="row-actions">
            <button class="ghost" type="button" data-edit-party="${esc(party.id)}">Edit</button>
            <button class="ghost danger" type="button" data-delete-party="${esc(party.id)}">Delete</button>
          </div>
        </article>`).join('') || '<p class="note">No party registered yet.</p>'}
    </div>`;
}

function designationsAdmin() {
  return `
    <div class="section-head"><div><p class="kicker">Fixed hierarchy</p><h2>Designations</h2></div></div>
    <div class="list">
      ${(state.designations || []).map((designation) => `
        <form class="card person" data-designation="${esc(designation.id)}">
          <div><strong>${esc(designation.id)}</strong><p class="meta">Order ${designation.order}</p></div>
          <input name="title" value="${esc(designation.title)}" />
          <button class="btn" type="submit">Save title</button>
        </form>`).join('')}
    </div>`;
}

function areasAdmin() {
  return `
    <div class="section-head"><div><p class="kicker">Where the contest is held</p><h2>Areas</h2></div></div>
    <form class="card form" id="area-form">
      ${field('Area name', 'name', '', 'placeholder="Block A" required')}
      <button class="btn" type="submit">Add area</button>
    </form>
    <div class="list" style="margin-top:14px">
      ${(state.areas || []).map((area) => `<article class="card person"><div><strong>${esc(area.name)}</strong><p class="meta">${esc(area.id)}</p></div><button class="ghost danger" data-delete-area="${esc(area.id)}" type="button">Delete</button></article>`).join('') || '<p class="note">Add the areas or blocks of DC Colony.</p>'}
    </div>`;
}

function candidatesAdmin() {
  const designationOptions = (state.designations || []).map((item) => ({ id: item.id, label: item.title }));
  const areaOptions = (state.areas || []).map((item) => ({ id: item.id, label: item.name }));
  const partyOptions = (state.parties || []).map((item) => ({ id: item.id, label: item.name }));
  const ready = designationOptions.length && areaOptions.length && partyOptions.length;
  return `
    <div class="section-head"><div><p class="kicker">One or many per designation</p><h2>Candidates</h2></div></div>
    ${ready ? `<form class="card form-card split" id="candidate-form">
      <div class="form">
        <input type="hidden" name="id" />
        ${field('Name', 'name', '', 'required')}
        ${field('CNIC', 'cnic', '', 'required')}
        ${field('Phone', 'phone', '', 'required')}
        ${selectField('Designation', 'designationId', designationOptions)}
        ${selectField('Area', 'areaId', areaOptions)}
        ${selectField('Party', 'partyId', partyOptions)}
        <label>Candidate picture (optional; defaults to party flag)<input type="file" name="photo" accept="image/*" /></label>
        <button class="btn" type="submit">Save candidate</button>
      </div>
      <div>
        <p class="note">Party picture</p>
        <div class="preview" id="candidate-preview"><span>Select a party</span></div>
      </div>
    </form>` : `<div class="panel"><p>Register a party, keep the designations, and add an area before adding candidates.</p></div>`}
    <div class="list">
      ${(state.areas || []).map((area) => {
        const group = (state.candidates || []).filter((candidate) => candidate.areaId === area.id);
        if (!group.length) return '';
        return `<div><h3>${esc(area.name)}</h3>${group.map((candidate) => `
          <article class="card person">
            <div><strong>${esc(candidate.name)}</strong><p class="meta">${esc(designationById(candidate.designationId)?.title)} · ${esc(partyById(candidate.partyId)?.name)} · ${esc(candidate.cnic)}</p></div>
            <button class="ghost danger" data-delete-candidate="${esc(candidate.id)}" type="button">Delete</button>
          </article>`).join('')}</div>`;
      }).join('') || '<p class="note">No candidates yet.</p>'}
    </div>`;
}

function membersAdmin() {
  return `
    <div class="section-head"><div><p class="kicker">Voters</p><h2>Members</h2></div></div>
    <div class="list">
      ${(state.voters || []).map((voter) => `<article class="card person"><div><strong>${esc(voter.name)}</strong><p class="meta">${esc(voter.cnic)} · ${esc(voter.phone || '')} · ${esc(areaById(voter.areaId)?.name || '')}</p></div><span class="meta">${voter.status === 'authenticated' ? 'Authenticated' : 'Biometric pending'}${voter.hasVoted ? ' · Voted' : ''}</span></article>`).join('') || '<p class="note">No members registered.</p>'}
    </div>`;
}

function tally(candidateId) {
  return (state.votes || []).filter((vote) => vote.candidateId === candidateId).length;
}

function reportAdmin() {
  const voters = state.voters || [];
  const authenticated = voters.filter((voter) => voter.status === 'authenticated');
  const voted = authenticated.filter((voter) => voter.hasVoted);
  const participating = state.participatingMembers || 0;
  const turnout = authenticated.length ? Math.round((participating / authenticated.length) * 100) : 0;
  const rows = [];
  for (const area of state.areas || []) {
    for (const designation of state.designations || []) {
      const candidates = (state.candidates || []).filter(
        (candidate) => candidate.areaId === area.id && candidate.designationId === designation.id
      );
      const counts = candidates.map((candidate) => ({ candidate, votes: tally(candidate.id) }));
      const top = counts.reduce((best, item) => (item.votes > best ? item.votes : best), 0);
      counts.forEach((item) => rows.push({ area, designation, ...item, winner: item.votes > 0 && item.votes === top }));
    }
  }
  const winners = rows.filter((row) => row.winner && !rows.some(
    (other) => other.winner && other !== row && other.area.id === row.area.id && other.designation.id === row.designation.id && other.votes === row.votes && other.candidate.id !== row.candidate.id
  ));
  const ties = rows.filter((row) => row.winner && rows.some(
    (other) => other.winner && other.candidate.id !== row.candidate.id && other.area.id === row.area.id && other.designation.id === row.designation.id && other.votes === row.votes
  ));
  return `
    <div class="section-head"><div><p class="kicker">Election office</p><h2>${state.phase === 'closed' ? 'Final' : 'Provisional'} report</h2></div><button class="ghost" type="button" id="print-report">Print report</button></div>
    <div class="stats">
      <div class="stat"><span class="meta">Authenticated members</span><b>${authenticated.length}</b></div>
      <div class="stat"><span class="meta">Completed ballots</span><b>${voted.length}</b></div>
      <div class="stat"><span class="meta">Turnout</span><b>${turnout}%</b></div>
    </div>
    <p class="note">${voters.length} registered · ${participating} participated · ${participating - voted.length} incomplete ballots. Turnout counts authenticated members who cast at least one vote.</p>
    <h3>${state.phase === 'closed' ? 'Final winners' : 'Current leaders'}</h3>
    <div class="grid">
      ${winners.map((row) => `<article class="card"><p class="meta">${esc(row.area.name)} · ${esc(row.designation.title)}</p><h3>${esc(row.candidate.name)}</h3><p>${esc(partyById(row.candidate.partyId)?.name || '')}</p><p class="winner">${row.votes} votes</p></article>`).join('') || '<p class="note">Winners appear after votes are cast. A tie is listed in the full count instead of a single winner.</p>'}
    </div>
    ${ties.length ? `<h3>Tied seats — no single winner</h3><div class="list">${ties.map((row) => `<p class="note">${esc(row.area.name)} · ${esc(row.designation.title)} · ${esc(row.candidate.name)}: ${row.votes} votes</p>`).join('')}</div>` : ''}
    <h3>All candidates</h3>
    <table>
      <thead><tr><th>Area</th><th>Designation</th><th>Candidate</th><th>Party</th><th>Votes</th></tr></thead>
      <tbody>
        ${rows.map((row) => `<tr><td>${esc(row.area.name)}</td><td>${esc(row.designation.title)}</td><td>${esc(row.candidate.name)}</td><td>${esc(partyById(row.candidate.partyId)?.name || '')}</td><td class="${row.winner && !ties.includes(row) ? 'winner' : ''}">${row.votes}</td></tr>`).join('') || '<tr><td colspan="5">No candidates.</td></tr>'}
      </tbody>
    </table>`;
}

function settingsAdmin() {
  return `
    <div class="section-head"><div><h2>Settings</h2></div></div>
    <div class="card form"><h3>Election status: ${esc(state.phase)}</h3><p class="note">Opening voting locks registrations and candidate setup. Closing voting is final and publishes final winners in the admin report.</p>${state.phase === 'setup' ? '<button class="btn" data-phase="voting">Open voting</button>' : state.phase === 'voting' ? '<button class="btn" data-phase="closed">Close voting and finalize results</button>' : '<p>Polling is closed.</p>'}</div>
    <form class="card form" id="password-form">
      ${field('New admin password', 'password', '', 'type="password" minlength="6" required')}
      <button class="btn" type="submit">Update password</button>
    </form>`;
}

function render() {
  const { page } = route();
  if (!state) {
    app.innerHTML = shell('<p>Loading election records…</p>');
    return;
  }
  if (page === 'register') app.innerHTML = registerView();
  else if (page === 'vote') app.innerHTML = voteView();
  else if (page === 'admin') app.innerHTML = adminView();
  else app.innerHTML = homeView();
  const candidateForm = document.querySelector('#candidate-form');
  if (candidateForm) {
    const flag = partyById(candidateForm.elements.partyId.value)?.flag;
    document.querySelector('#candidate-preview').innerHTML = flag ? `<img src="${esc(flag)}" alt="Party flag" />` : '<span>Party has no flag yet</span>';
  }
}

function formData(form) {
  return Object.fromEntries(new FormData(form).entries());
}

function holdScan(button) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    let settled = false;
    button.classList.add('scan');
    const timer = window.setTimeout(() => finish(true), 900);
    const up = () => {
      if (Date.now() - start < 900) finish(false);
    };
    function finish(ok) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeEventListener('pointerup', up);
      button.classList.remove('scan');
      if (ok) resolve();
      else reject(new Error('Biometric verification failed. Hold the sensor until the scan completes.'));
    }
    window.addEventListener('pointerup', up);
  });
}

function rememberVote(result) {
  voteToken = result.token || voteToken;
  if (result.voter) voteVoter = result.voter;
  votedDesignationIds = result.votedDesignationIds || [];
  sessionStorage.setItem('dc-vote-token', voteToken);
  sessionStorage.setItem('dc-vote-voter', JSON.stringify(voteVoter));
  sessionStorage.setItem('dc-voted-seats', JSON.stringify(votedDesignationIds));
}

function clearVoteSession() {
  voteToken = '';
  voteVoter = null;
  votedDesignationIds = [];
  sessionStorage.removeItem('dc-vote-token');
  sessionStorage.removeItem('dc-vote-voter');
  sessionStorage.removeItem('dc-voted-seats');
}

document.body.addEventListener('click', async (event) => {
  if (event.target.id === 'print-report') { window.print(); return; }
  if (event.target.dataset.phase) {
    if (busy) return;
    if (!window.confirm(event.target.dataset.phase === 'voting' ? 'Open voting? Registration and candidate setup will be locked.' : 'Close voting permanently and finalize results?')) return;
    busy = true;
    try { await act('setPhase', { phase: event.target.dataset.phase }, true); await refresh('Election status updated.'); }
    catch (err) { flash('error', err.message); render(); }
    finally { busy = false; }
    return;
  }
  const voteId = event.target.closest('[data-vote]')?.dataset.vote;
  if (voteId) {
    if (busy) return;
    busy = true;
    document.querySelectorAll('[data-vote]').forEach((button) => { button.disabled = true; });
    flash('', '');
    try {
      const result = await act('castVote', { token: voteToken, candidateId: voteId });
      rememberVote(result);
      await loadState();
      if (result.hasVoted) {
        clearVoteSession();
        voteFinished = true;
      }
      render();
    } catch (err) {
      flash('error', err.message);
      render();
    } finally {
      busy = false;
    }
    return;
  }
  if (event.target.id === 'save-party') {
    event.preventDefault();
    const form = document.querySelector('#party-form');
    if (!form.reportValidity() || busy) return;
    busy = true;
    flash('', '');
    try {
      const data = formData(form);
      const file = form.elements.flag.files[0];
      const payload = { name: data.name };
      if (data.partyId) payload.id = data.partyId;
      if (file) payload.flag = await readImage(file, 'flag');
      await act('saveParty', payload, true);
      await refresh('Party saved.');
    } catch (err) {
      flash('error', err.message);
      render();
    } finally {
      busy = false;
    }
    return;
  }
  if (event.target.id === 'logout') {
    adminToken = '';
    sessionStorage.removeItem('dc-admin');
    notice = '';
    await loadState();
    location.hash = '#/admin/parties';
    render();
    return;
  }
  const partyId = event.target.dataset.editParty;
  if (partyId) {
    const party = partyById(partyId);
    const form = document.querySelector('#party-form');
    form.elements.partyId.value = party.id;
    form.elements.name.value = party.name;
    const preview = document.querySelector('#flag-preview');
    preview.innerHTML = party.flag ? `<img src="${party.flag}" alt="" />` : '<span>Flag preview</span>';
  }
  const deleteParty = event.target.dataset.deleteParty;
  const deleteArea = event.target.dataset.deleteArea;
  const deleteCandidate = event.target.dataset.deleteCandidate;
  if (deleteParty || deleteArea || deleteCandidate) {
    const type = deleteParty ? 'deleteParty' : deleteArea ? 'deleteArea' : 'deleteCandidate';
    const id = deleteParty || deleteArea || deleteCandidate;
    try {
      await act(type, { id }, true);
      await refresh('Removed.');
    } catch (err) {
      flash('error', err.message);
      render();
    }
  }
});

document.body.addEventListener('submit', async (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  const formId = form.getAttribute('id');
  event.preventDefault();
  if (busy) return;
  busy = true;
  try {
    if (formId === 'login-form') {
      const result = await act('login', formData(form));
      adminToken = result.token;
      sessionStorage.setItem('dc-admin', adminToken);
      flash('ok', '');
      error = '';
      await loadState();
      render();
    } else if (formId === 'register-form') {
      const result = await act('registerVoter', formData(form));
      pendingEnrollment = { voterId: result.voter.id, enrollmentToken: result.enrollmentToken };
      sessionStorage.setItem('dc-enrollment', JSON.stringify(pendingEnrollment));
      form.hidden = true;
      const enroll = document.querySelector('#enroll-form');
      enroll.hidden = false;
      enroll.elements.voterId.value = result.voter.id;
      error = '';
      notice = '';
    } else if (formId === 'area-form') {
      await act('saveArea', formData(form), true);
      await refresh('Area saved.');
    } else if (formId === 'candidate-form') {
      const data = formData(form);
      const file = form.elements.photo.files[0];
      const payload = { ...data, id: data.id || undefined };
      if (file) payload.photo = await readImage(file, 'photo');
      await act('saveCandidate', payload, true);
      await refresh('Candidate saved.');
    } else if (formId === 'password-form') {
      await act('setPassword', formData(form), true);
      form.reset();
      flash('ok', 'Password updated.');
      render();
    } else if (form.dataset.designation) {
      await act('renameDesignation', { id: form.dataset.designation, title: formData(form).title }, true);
      await refresh('Designation title saved.');
    }
  } catch (err) {
    flash('error', err.message);
    render();
    if (formId === 'register-form') {
      const enroll = document.querySelector('#enroll-form');
      if (enroll && !enroll.hidden) {
        document.querySelector('#register-form').hidden = true;
      }
    }
  } finally {
    busy = false;
  }
});

function sensorScan(button) {
  button.textContent = 'Scanning…';
  button.classList.add('scan');
  return new Promise((resolve) => {
    window.setTimeout(() => {
      button.classList.remove('scan');
      button.textContent = 'Scan finger';
      resolve();
    }, 900);
  });
}

document.body.addEventListener('click', async (event) => {
  const sensor = event.target;
  if (busy || (sensor.id !== 'enroll-sensor' && sensor.id !== 'verify-sensor')) return;
  busy = true;
  sensor.disabled = true;
  try {
    if (sensor.id === 'verify-sensor') {
      const form = document.querySelector('#verify-form');
      if (!form.reportValidity()) return;
      await sensorScan(sensor);
      const result = await act('verifyBiometric', { cnic: formData(form).cnic, browserScan: true });
      voteFinished = false;
      rememberVote(result);
      error = '';
      await loadState();
      render();
      return;
    }
    const form = document.querySelector('#enroll-form');
    const status = document.querySelector('#enroll-status');
    await sensorScan(sensor);
    await act('enrollBiometric', {
      voterId: form.elements.voterId.value,
      enrollmentToken: pendingEnrollment?.enrollmentToken,
      browserScan: true,
    });
    pendingEnrollment = null;
    sessionStorage.removeItem('dc-enrollment');
    status.textContent = 'Scan complete. This member is authenticated.';
    flash('ok', 'Member authenticated.');
    await loadState();
    render();
  } catch (err) {
    flash('error', err.message);
    const status = document.querySelector('#enroll-status');
    if (status) status.textContent = err.message;
    else render();
  } finally {
    busy = false;
    sensor.disabled = false;
    sensor.classList.remove('scan');
  }
});

document.body.addEventListener('change', () => {
  const partyForm = document.querySelector('#party-form');
  if (partyForm?.elements.flag?.files?.[0]) {
    readImage(partyForm.elements.flag.files[0], 'flag').then((src) => {
      document.querySelector('#flag-preview').innerHTML = `<img src="${src}" alt="" />`;
    }).catch((err) => flash('error', err.message));
  }
  const candidateForm = document.querySelector('#candidate-form');
  if (!candidateForm) return;
  const preview = document.querySelector('#candidate-preview');
  const file = candidateForm.elements.photo.files?.[0];
  if (file) {
    readImage(file, 'photo').then((src) => { preview.innerHTML = `<img src="${src}" alt="" />`; });
    return;
  }
  const party = partyById(candidateForm.elements.partyId.value);
  preview.innerHTML = party?.flag ? `<img src="${party.flag}" alt="" />` : '<span>Party has no flag yet</span>';
});

window.addEventListener('hashchange', () => {
  error = '';
  notice = '';
  render();
});

window.addEventListener('popstate', () => {
  if (voteToken) {
    history.pushState({ ballot: true }, '', '#/vote');
    render();
  }
});

loadState().then(render).catch((err) => {
  app.innerHTML = `<div class="shell"><p class="error">${esc(err.message)}</p></div>`;
});
