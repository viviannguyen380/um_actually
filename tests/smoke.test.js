const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appSource = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');

class MemoryStorage {
  constructor(shared = new Map()) { this.shared = shared; }
  getItem(key) { return this.shared.has(key) ? this.shared.get(key) : null; }
  setItem(key, value) { this.shared.set(key, String(value)); }
  removeItem(key) { this.shared.delete(key); }
  clear() { this.shared.clear(); }
}

function createHarness(sharedLocal = new Map(), sharedSession = new Map()) {
  const elements = new Map();
  const makeHost = () => ({
    dataset: {},
    innerHTML: '',
    insertAdjacentHTML(_position, html) { this.innerHTML += html; },
    querySelector() { return null; },
    prepend() {},
  });
  const app = makeHost();
  const modal = makeHost();
  const phone = makeHost();
  const shell = { appendChild(node) { this.lastChild = node; } };
  const document = {
    getElementById(id) {
      if (id === 'app') return app;
      if (id === 'modalhost') return modal;
      return elements.get(id) || null;
    },
    querySelector(selector) {
      if (selector === '.phone') return phone;
      if (selector === '.shell') return shell;
      return null;
    },
    querySelectorAll() { return []; },
    createElement() {
      return {
        className: '', innerHTML: '', remove() {},
        setAttribute() {},
        querySelector() { return { scrollTop: 0, scrollHeight: 0 }; },
      };
    },
  };
  const alerts = [];
  const context = vm.createContext({
    document,
    localStorage: new MemoryStorage(sharedLocal),
    sessionStorage: new MemoryStorage(sharedSession),
    console,
    alert: message => alerts.push(String(message)),
    confirm: () => true,
    URL,
    AbortSignal,
    structuredClone,
    setTimeout,
    clearTimeout,
    fetch: async () => { throw new Error('Network is disabled in smoke tests'); },
  });
  vm.runInContext(appSource, context, { filename: 'script.js' });
  return {
    app, modal, shell, elements, alerts, context,
    run(code) { return vm.runInContext(code, context); },
  };
}

(async () => {
  const local = new Map();
  const session = new Map();
  const h = createHarness(local, session);

  // Onboarding stays separate from the primary navigation.
  assert.match(h.app.innerHTML, /select your language/i);
  assert.doesNotMatch(h.app.innerHTML, /Primary navigation/);

  // Flow A: complete onboarding and reach Home.
  h.elements.set('lang', { value: 'English' });
  h.run('onboardNext()');
  h.elements.set('state', { value: 'California' });
  h.run('onboardNext()');
  h.run('onboardNext()');
  h.run('onboardNext()');
  h.run('onboardNext()');
  assert.equal(h.run('s.screen'), 'home');
  assert.equal(h.run('s.profile.state'), 'California');

  // Home, Archived, and Profile tabs render without changing architecture.
  assert.match(h.app.innerHTML, />Home</);
  assert.match(h.app.innerHTML, />Archived</);
  assert.match(h.app.innerHTML, />Profile</);
  assert.match(h.app.innerHTML, /Your active problems/);
  h.run(`go('profile')`);
  assert.match(h.app.innerHTML, /AI generation \(optional\)/);
  assert.match(h.app.innerHTML, /Preferred language/);
  h.run(`go('home')`);

  // Create a demo-mode problem and arrive at the guided Summary.
  h.elements.set('caseDescription', { value: 'I received a parking ticket near campus.' });
  await h.run('generateCase()');
  const caseId = h.run('s.active');
  assert.ok(caseId);
  assert.match(h.app.innerHTML, /Guided summary/);
  assert.match(h.app.innerHTML, /Part 1 of 3/);
  assert.match(h.app.innerHTML, /User-provided/);

  // Flow B: comprehension state, optional continuation, and simpler demo explanation.
  h.run('acknowledgeSummary(0)');
  assert.equal(h.run('current().summaryProgress.current'), 1);
  assert.equal(h.run('current().summaryProgress.acknowledged[0]'), true);
  await h.run('explainSimply()');
  assert.ok(h.run('current().summaryProgress.simpleText.length > 20'));
  assert.match(h.app.innerHTML, /Simpler explanation/);
  assert.match(h.app.innerHTML, /Ask a question/);
  h.run('openQuestions()');
  assert.match(h.shell.lastChild.innerHTML, /Questions & context/);
  h.run('closeQuestions()');
  h.run('continueSummary(1)');
  assert.match(h.app.innerHTML, /Part 3 of 3/);
  assert.match(h.app.innerHTML, /Explore options/);
  h.run(`setTab('options')`);
  assert.match(h.app.innerHTML, /Compare your options/);

  // Flow C: each option retains its own checklist progress when switching.
  h.run(`setTab('steps')`);
  assert.match(h.app.innerHTML, /Viewing steps for:/);
  assert.ok(h.run('optionData(current()).length >= 2'));
  h.run('toggleStep(0,0,true)');
  h.run('chooseOption(1)');
  h.run('toggleStep(1,0,true)');
  h.run('chooseOption(0)');
  assert.equal(h.run('current().checks[0][0]'), true);
  assert.equal(h.run('current().checks[1][0]'), true);
  assert.equal(h.run('current().selectedOption'), 0);
  assert.match(h.app.innerHTML, /Next up:/);

  // Flow D: complete, archive, reopen, and restore without losing case history.
  h.run(`current().chat=[{role:'user',content:'Saved question'}];optionData(current())[0].steps.forEach((_,i)=>toggleStep(0,i,true));persist()`);
  assert.match(h.app.innerHTML, /Your checklist is complete!/);
  assert.match(h.app.innerHTML, /Archive problem/);
  h.run(`archiveCase('${caseId}')`);
  assert.equal(h.run('s.screen'), 'archived');
  assert.equal(h.run('s.cases[0].archived'), true);
  assert.match(h.app.innerHTML, /Archived problems/);
  h.run(`openCase('${caseId}')`);
  assert.equal(h.run('current().chat[0].content'), 'Saved question');
  assert.equal(h.run('current().checks[0][0]'), true);
  h.run(`restoreCase('${caseId}')`);
  assert.equal(h.run('s.screen'), 'home');
  assert.equal(h.run('s.cases[0].archived'), false);

  // Flow E: reload restores profile, cases, selected option, and per-option progress.
  const reloaded = createHarness(local, session);
  assert.equal(reloaded.run('s.profile.language'), 'English');
  assert.equal(reloaded.run('s.cases.length'), 1);
  assert.equal(reloaded.run('s.cases[0].checks[0][0]'), true);
  assert.equal(reloaded.run('s.cases[0].checks[1][0]'), true);

  // A material fact change invalidates prior acknowledgements, but not unrelated case data.
  reloaded.run(`s.active='${caseId}';s.screen='case';s.tab='summary';render();acknowledgeSummary(0);current().description+=' Corrected detail.';render()`);
  assert.equal(reloaded.run('current().summaryProgress.current'), 0);
  assert.equal(reloaded.run('current().summaryProgress.needsReview'), true);
  assert.equal(reloaded.run('current().chat[0].content'), 'Saved question');
  assert.equal(reloaded.run('current().checks[1][0]'), true);

  // A saved document and its field explorer share Part 1 of the guided summary.
  reloaded.run(`Object.assign(current(), {
    image: 'data:image/jpeg;base64,YQ==', imageName: 'notice.jpg', photoKind: 'document',
    explorerFields: [
      {label: 'Vehicle <type>', original: 'Car', explanation: 'The vehicle category.', x: 40, y: 25},
      {label: 'Invalid marker', original: 'Car', explanation: '', x: 110, y: 50}
    ]
  });render()`);
  assert.match(reloaded.app.innerHTML, /Uploaded document/);
  assert.match(reloaded.app.innerHTML, /aria-label="Vehicle &lt;type&gt;"/);
  assert.match(reloaded.app.innerHTML, /style="left:40%;top:25%"/);
  assert.match(reloaded.app.innerHTML, /Correct field/);
  assert.doesNotMatch(reloaded.app.innerHTML, /Invalid marker/);
  reloaded.run(`current().photoKind='scene';render()`);
  assert.match(reloaded.app.innerHTML, /Uploaded image/);
  assert.doesNotMatch(reloaded.app.innerHTML, /explorer-marker/);

  // Core inline handlers used by the updated UI exist at runtime.
  for (const name of ['home','archived','profile','openCase','restoreCase','archiveCase','guidedSummary','acknowledgeSummary','explainSimply','options','steps']) {
    assert.equal(reloaded.run(`typeof ${name}`), 'function', `${name} should be a function`);
  }

  console.log('Smoke flows A-E passed.');
})();
