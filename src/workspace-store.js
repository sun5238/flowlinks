const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ReadingGraph } = require('./graph');

const FILE_NAME = 'flowlinks.json';

function formatAt(value, indentation) {
  return JSON.stringify(value, null, 2).replace(/\n/g, `\n${' '.repeat(indentation)}`);
}

class WorkspaceStore {
  constructor(vscode, folder) {
    this.vscode = vscode;
    this.folder = folder;
    this.directory = path.join(folder.uri.fsPath, '.vscode');
    this.file = path.join(this.directory, FILE_NAME);
    this.base = null;
    this.cachedGraph = null;
    this.elementJson = new Map();
  }

  static forWorkspace(vscode) {
    const folders = vscode.workspace.workspaceFolders;
    if (folders?.length !== 1 || folders[0].uri.scheme !== 'file') return undefined;
    return new WorkspaceStore(vscode, folders[0]);
  }

  async readRaw() {
    try {
      return await fs.readFile(this.file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  decode(raw) {
    const saved = JSON.parse(raw);
    if (saved.format !== 'flowlinks-workspace-v1' || saved.graph?.version !== 3 || !saved.graph.elements) {
      throw new Error('Unsupported or damaged shared FlowLinks data');
    }
    const graph = structuredClone(saved.graph);
    const nodes = Object.values(graph.elements).filter(element => element.kind === 'node');
    for (const node of nodes) {
      if (node.uri && typeof node.uri === 'object') {
        const relative = node.uri.relativePath;
        if (typeof relative !== 'string' || !relative || path.isAbsolute(relative) || relative.split('/').includes('..') ||
            relative.includes('\\')) {
          throw new Error('Invalid shared FlowLinks source path');
        }
        node.uri = this.vscode.Uri.file(path.join(this.folder.uri.fsPath, ...relative.split('/'))).toString();
      }
    }
    return new ReadingGraph(graph).snapshot();
  }

  encodeElement(node) {
    if (node.kind !== 'node') return node;
    const uri = this.vscode.Uri.parse(node.uri);
    if (uri.scheme === 'file') {
      const relative = path.relative(this.folder.uri.fsPath, uri.fsPath);
      if (relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)) {
        return { ...node, uri: { relativePath: relative.split(path.sep).join('/') } };
      }
    }
    return node;
  }

  encode(snapshot) {
    const elements = {};
    for (const [id, element] of Object.entries(snapshot.elements)) elements[id] = this.encodeElement(element);
    const graph = { ...snapshot, elements };
    return `${JSON.stringify({ format: 'flowlinks-workspace-v1', graph }, null, 2)}\n`;
  }

  encodeGraph(graph) {
    if (this.cachedGraph !== graph) {
      this.cachedGraph = graph;
      this.elementJson.clear();
    }
    const { data } = graph;
    const entries = [];
    for (const [id, element] of Object.entries(data.elements)) {
      const version = graph.elementVersions.get(id);
      let cached = this.elementJson.get(id);
      if (!cached || cached.version !== version) {
        cached = { version, text: `      ${JSON.stringify(id)}: ${formatAt(this.encodeElement(element), 6)}` };
        this.elementJson.set(id, cached);
      }
      entries.push(cached.text);
    }
    for (const id of this.elementJson.keys()) {
      if (!Object.hasOwn(data.elements, id)) this.elementJson.delete(id);
    }
    const elementEntries = entries.length ? `\n${entries.join(',\n')}\n    ` : '';
    return `{
  "format": "flowlinks-workspace-v1",
  "graph": {
    "version": ${JSON.stringify(data.version)},
    "elements": {${elementEntries}},
    "groupOrder": ${formatAt(data.groupOrder, 4)},
    "activeGroupId": ${JSON.stringify(data.activeGroupId)}
  }
}\n`;
  }

  async load() {
    const raw = await this.readRaw();
    if (raw === null) {
      this.base = null;
      return undefined;
    }
    const snapshot = this.decode(raw);
    this.base = raw;
    return snapshot;
  }

  async refresh() {
    const expected = this.base;
    const raw = await this.readRaw();
    if (this.base !== expected) return undefined;
    if (raw === this.base) return undefined;
    const snapshot = raw === null ? new ReadingGraph().snapshot() : this.decode(raw);
    this.base = raw;
    return snapshot;
  }

  async atomicWrite(file, contents) {
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, contents, { flag: 'wx' });
      await fs.rename(temp, file);
    } finally {
      await fs.unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }

  async save(snapshot) {
    return this.saveEncoded(this.encode(snapshot));
  }

  async saveEncoded(serialized) {
    await fs.mkdir(this.directory, { recursive: true });
    await this.atomicWrite(this.file, serialized);
    this.base = serialized;
  }

  watch(onChange) {
    const watcher = this.vscode.workspace.createFileSystemWatcher(
      new this.vscode.RelativePattern(this.folder, `.vscode/${FILE_NAME}`)
    );
    const listeners = [watcher.onDidCreate(onChange), watcher.onDidChange(onChange), watcher.onDidDelete(onChange)];
    return { dispose() { listeners.forEach(listener => listener.dispose()); watcher.dispose(); } };
  }
}

module.exports = { WorkspaceStore };
