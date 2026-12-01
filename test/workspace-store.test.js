const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { ReadingGraph } = require('../src/graph');
const { WorkspaceStore } = require('../src/workspace-store');

function store(root) {
  const vscode = {
    Uri: {
      parse: uri => ({ scheme: 'file', fsPath: fileURLToPath(uri) }),
      file: file => ({ toString: () => pathToFileURL(file).toString() }),
    },
  };
  return new WorkspaceStore(vscode, { uri: { fsPath: root } });
}

function graph(root) {
  const result = new ReadingGraph();
  const group = result.addGroup('Request');
  result.addNode({ uri: pathToFileURL(path.join(root, 'src', 'main.rs')).toString(),
    line: 2, character: 0, name: 'entry', groupId: group.id });
  return result;
}

test('shared file uses relative source paths across different mounts', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'flowlinks-store-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const first = store(root);
  const initial = graph(root);
  assert.equal(await first.load(), undefined);
  await first.save(initial.snapshot());
  const raw = JSON.parse(await fs.readFile(first.file, 'utf8'));
  assert.deepEqual(Object.values(raw.graph.elements).find(element => element.kind === 'node').uri, { relativePath: 'src/main.rs' });

  const otherRoot = path.join(root, 'different-mount');
  const second = store(otherRoot);
  const loaded = new ReadingGraph(second.decode(await fs.readFile(first.file, 'utf8')));
  assert.equal(loaded.nodes()[0].uri, pathToFileURL(path.join(otherRoot, 'src', 'main.rs')).toString());
  assert.equal(loaded.nodes()[0].line, 2);
});

test('encoding a shared graph converts paths without cloning or mutating the full snapshot', () => {
  const root = '/workspace/project';
  const shared = store(root);
  const snapshot = graph(root).snapshot();
  const node = Object.values(snapshot.elements).find(element => element.kind === 'node');
  Object.freeze(node);
  Object.freeze(snapshot.elements);
  Object.freeze(snapshot);
  const clone = global.structuredClone;
  let copies = 0;
  global.structuredClone = (...args) => { copies++; return clone(...args); };
  let encoded;
  try {
    encoded = JSON.parse(shared.encode(snapshot));
  } finally {
    global.structuredClone = clone;
  }
  assert.equal(copies, 0, 'each save already receives a graph snapshot');
  assert.equal(node.uri, pathToFileURL(path.join(root, 'src', 'main.rs')).toString());
  assert.deepEqual(Object.values(encoded.graph.elements).find(element => element.kind === 'node').uri, { relativePath: 'src/main.rs' });
});

test('cached encoding reuses unchanged nodes and keeps the existing file format', () => {
  const root = '/workspace/project';
  const shared = store(root);
  const reading = graph(root);
  const groupId = reading.data.activeGroupId;
  const first = reading.nodes()[0];
  const child = reading.addNode({ uri: first.uri, line: 3, character: 0, name: 'child', groupId }).node;
  const other = reading.addNode({ uri: first.uri, line: 4, character: 0, name: 'other', groupId }).node;
  const encodedNodes = [];
  const encodeElement = shared.encodeElement.bind(shared);
  shared.encodeElement = element => { encodedNodes.push(element.id); return encodeElement(element); };
  const check = expected => {
    const baseline = shared.encode(reading.snapshot());
    encodedNodes.length = 0;
    assert.equal(shared.encodeGraph(reading), baseline);
    assert.deepEqual(encodedNodes, expected);
  };

  check([groupId, first.id, child.id, other.id]);
  check([]);
  reading.setNote(groupId, 'group note');
  check([groupId]);
  reading.setNote(child.id, 'updated note');
  check([child.id]);
  reading.moveUp(other.id);
  check([groupId]);
  reading.moveOnto(child.id, first.id);
  check([groupId, first.id, child.id]);
  const link = reading.addLink(child.id, other.id, 'ready').link;
  check([child.id, link.id]);
  reading.editLink(child.id, link.id, 'retry');
  check([link.id]);
  reading.setNote(link.id, 'cross-thread');
  check([link.id]);
  reading.deleteLink(child.id, link.id);
  check([child.id]);
  reading.updatePosition(other.id, { line: 5, character: 0 }, { line: 5, character: 1 });
  check([other.id]);
  reading.deleteNode(first.id);
  check([groupId, child.id]);
  assert.equal(shared.elementJson.has(first.id), false);

  const replacement = graph(root);
  shared.encodeGraph(replacement);
  assert.deepEqual([...shared.elementJson.keys()], [replacement.data.activeGroupId, replacement.nodes()[0].id]);
});

test('cached encoding updates moved subtrees and incoming links when groups are deleted', () => {
  const root = '/workspace/project';
  const shared = store(root);
  const reading = graph(root);
  const first = reading.nodes()[0];
  const child = reading.addNode({ uri: first.uri, line: 3, character: 0, name: 'child', groupId: first.groupId }).node;
  reading.moveOnto(child.id, first.id);
  const second = reading.addGroup('Second');
  const receiver = reading.addNode({ uri: first.uri, line: 4, character: 0, name: 'receiver', groupId: second.id }).node;
  reading.addLink(receiver.id, child.id, 'ready');
  shared.encodeGraph(reading);

  reading.moveOnto(first.id, second.id);
  assert.equal(shared.encodeGraph(reading), shared.encode(reading.snapshot()));
  reading.deleteGroup(second.id);
  assert.equal(shared.encodeGraph(reading), shared.encode(reading.snapshot()));
  assert.deepEqual([...shared.elementJson.keys()], [reading.groups()[0].id]);
});

test('a stale instance can replace the complete shared snapshot', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'flowlinks-store-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const first = store(root);
  const second = store(root);
  await first.load();
  await second.load();
  const initial = graph(root);
  await first.save(initial.snapshot());
  const stale = graph(root);
  stale.addGroup('Last writer');
  await second.save(stale.snapshot());
  assert.deepEqual(new ReadingGraph(await first.refresh()).groups().map(group => group.name), ['Request', 'Last writer']);
  assert.equal((await fs.readdir(first.directory)).filter(name => name.startsWith('flowlinks.conflict-')).length, 0);
  assert.equal(JSON.parse(await fs.readFile(first.file, 'utf8')).format, 'flowlinks-workspace-v1');
});

test('invalid shared data is rejected without replacing it or falling back to old state', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'flowlinks-store-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const shared = store(root);
  await fs.mkdir(shared.directory);
  await fs.writeFile(shared.file, '{broken');
  await assert.rejects(shared.load(graph(root).snapshot()), SyntaxError);
  assert.equal(await fs.readFile(shared.file, 'utf8'), '{broken');
});

test('a delayed read does not undo a newer local write', async () => {
  const shared = store('/test');
  let complete;
  shared.readRaw = () => new Promise(resolve => { complete = resolve; });
  const reading = shared.refresh();
  shared.base = 'newer';
  complete('older');
  assert.equal(await reading, undefined);
  assert.equal(shared.base, 'newer');
});
