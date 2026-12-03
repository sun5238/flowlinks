const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { GroupElement, SourceElement, LinkElement, restoreElement } = require('./elements');

function normalizeName(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 72) || 'Bookmark';
}

function sourceContext(uri, line) {
  let file = uri;
  try {
    file = path.basename(new URL(uri).pathname);
  } catch {
    file = path.basename(uri);
  }
  return `${file}:${line + 1}`;
}

class ReadingGraph {
  constructor(saved) {
    this.data = saved === undefined
      ? { version: 3, elements: {}, groupOrder: [], activeGroupId: null }
      : structuredClone(saved);
    this.validate();
    const nodes = {};
    const groups = {};
    for (const [id, data] of Object.entries(this.data.elements)) {
      const element = restoreElement(data);
      this.data.elements[id] = element;
      if (element.kind === 'node') nodes[id] = element;
      if (element.kind === 'group') groups[id] = element;
    }
    Object.defineProperties(this.data, {
      nodes: { value: nodes },
      groups: { value: groups },
    });
    this.byUri = new Map();
    this.nameKeys = new Set();
    this.elementVersions = new Map();
    for (const id of Object.keys(this.data.elements)) this.elementVersions.set(id, 0);
    for (const node of Object.values(this.data.nodes)) this.indexNode(node);
  }

  validate() {
    const { version, elements, groupOrder, activeGroupId } = this.data || {};
    if (version !== 3 || !elements || typeof elements !== 'object' || !Array.isArray(groupOrder) ||
        (groupOrder.length === 0 ? activeGroupId !== null : !elements[activeGroupId] || elements[activeGroupId].kind !== 'group')) {
      throw new Error('Unsupported or damaged FlowLinks data');
    }
    const seen = new Set();
    const groupNames = new Set();
    const nodeNames = new Set();
    const pending = [];
    for (const id of groupOrder) {
      const group = elements[id];
      if (!group || group.kind !== 'group' || group.id !== id || group.parentId !== null ||
          typeof group.name !== 'string' || !group.name.trim() || typeof group.note !== 'string' ||
          !Array.isArray(group.children) || groupNames.has(group.name.toLocaleLowerCase()) || seen.has(id)) {
        throw new Error('Invalid FlowLinks group');
      }
      seen.add(id);
      groupNames.add(group.name.toLocaleLowerCase());
      for (const childId of group.children) pending.push({ id: childId, parentId: id, groupId: id });
    }
    while (pending.length) {
      const { id, parentId, groupId } = pending.pop();
      const node = elements[id];
      if (!node || node.kind !== 'node' || node.id !== id || seen.has(id) ||
          node.parentId !== parentId || node.groupId !== groupId || typeof node.name !== 'string' ||
          typeof node.uri !== 'string' || typeof node.note !== 'string' ||
          !Array.isArray(node.children) || !Array.isArray(node.links) ||
          nodeNames.has(node.name.toLocaleLowerCase())) {
        throw new Error('Invalid FlowLinks node hierarchy');
      }
      seen.add(id);
      nodeNames.add(node.name.toLocaleLowerCase());
      for (const childId of node.children) pending.push({ id: childId, parentId: id, groupId });
      for (const linkId of node.links) {
        const link = elements[linkId];
        if (!link || link.kind !== 'link' || link.id !== linkId || seen.has(linkId) ||
            link.parentId !== id || typeof link.name !== 'string' || typeof link.note !== 'string' ||
            !Array.isArray(link.children) || link.children.length ||
            !elements[link.targetId] || elements[link.targetId].kind !== 'node') {
          throw new Error('Invalid FlowLinks link');
        }
        seen.add(linkId);
      }
    }
    if (seen.size !== Object.keys(elements).length) throw new Error('Disconnected FlowLinks element');
  }

  indexNode(node) {
    if (!this.byUri.has(node.uri)) this.byUri.set(node.uri, new Set());
    this.byUri.get(node.uri).add(node);
    this.nameKeys.add(node.name.toLocaleLowerCase());
    this.elementVersions.set(node.id, 0);
  }

  touchElement(element) {
    this.elementVersions.set(element.id, this.elementVersions.get(element.id) + 1);
  }

  addElement(element) {
    this.data.elements[element.id] = element;
    this.elementVersions.set(element.id, 0);
    if (element.kind === 'group') this.data.groups[element.id] = element;
    if (element.kind === 'node') {
      this.data.nodes[element.id] = element;
      this.indexNode(element);
    }
    return element;
  }

  removeElement(id) {
    delete this.data.elements[id];
    this.elementVersions.delete(id);
  }

  getElement(id) {
    return this.data.elements[id];
  }

  getLink(id) {
    const element = this.getElement(id);
    return element?.kind === 'link' ? element : undefined;
  }

  linksFrom(nodeId) {
    return this.requireNode(nodeId).links.map(id => this.getLink(id));
  }

  nodesForUri(uri) {
    return this.byUri.has(uri) ? [...this.byUri.get(uri)] : [];
  }

  nodeAtLine(uri, line) {
    const nodes = this.byUri.get(uri);
    if (!nodes) return undefined;

    let activeGroupNode;
    let firstNode;
    for (const node of nodes) {
      if (node.line !== line) continue;
      firstNode ??= node;
      if (node.groupId === this.data.activeGroupId) {
        activeGroupNode = node;
        break;
      }
    }
    return activeGroupNode || firstNode;
  }

  hasNodesInUri(uri) {
    return this.byUri.has(uri);
  }

  snapshot() {
    return structuredClone(this.data);
  }

  nodes() {
    return Object.values(this.data.nodes);
  }

  groups() {
    return this.data.groupOrder.map(id => this.data.groups[id]);
  }

  getGroup(id) {
    return this.data.groups[id];
  }

  requireGroup(id) {
    const group = this.getGroup(id);
    if (!group) throw new Error('Group no longer exists');
    return group;
  }

  addGroup(name) {
    const clean = normalizeName(name);
    if (!String(name).trim() || this.groups().some(group => group.name.toLocaleLowerCase() === clean.toLocaleLowerCase())) {
      throw new Error('A distinct group name is required');
    }
    const id = randomUUID();
    const group = this.addElement(new GroupElement({ id, name: clean }));
    this.data.groupOrder.push(id);
    this.data.activeGroupId = id;
    return group;
  }

  renameGroup(id, name) {
    const group = this.requireGroup(id);
    const clean = normalizeName(name);
    if (!String(name).trim() || this.groups().some(other => other.id !== id && other.name.toLocaleLowerCase() === clean.toLocaleLowerCase())) {
      throw new Error('A distinct group name is required');
    }
    group.name = clean;
    this.touchElement(group);
  }

  setActiveGroup(id) {
    this.requireGroup(id);
    if (this.data.activeGroupId === id) return false;
    this.data.activeGroupId = id;
    return true;
  }

  deleteGroup(id) {
    const group = this.requireGroup(id);
    const deleted = new Set();
    const pending = [...group.children];
    while (pending.length) {
      const nodeId = pending.pop();
      const node = this.requireNode(nodeId);
      deleted.add(nodeId);
      pending.push(...node.children);
      const indexed = this.byUri.get(node.uri);
      indexed.delete(node);
      if (indexed.size === 0) this.byUri.delete(node.uri);
      this.nameKeys.delete(node.name.toLocaleLowerCase());
      for (const linkId of node.links) this.removeElement(linkId);
      this.removeElement(nodeId);
      delete this.data.nodes[nodeId];
    }
    for (const node of this.nodes()) {
      const links = node.links.filter(linkId => {
        if (!deleted.has(this.getLink(linkId).targetId)) return true;
        this.removeElement(linkId);
        return false;
      });
      if (links.length !== node.links.length) {
        node.links = links;
        this.touchElement(node);
      }
    }
    this.removeElement(id);
    delete this.data.groups[id];
    this.data.groupOrder.splice(this.data.groupOrder.indexOf(id), 1);
    if (this.data.activeGroupId === id) this.data.activeGroupId = this.data.groupOrder.at(-1) || null;
  }

  get(id) {
    return this.data.nodes[id];
  }

  siblings(parentId) {
    return (this.getGroup(parentId) || this.requireNode(parentId)).children;
  }

  findAt(uri, line, character, groupId) {
    return this.nodesForUri(uri).find(node => node.groupId === groupId && node.line === line && node.character === character);
  }

  uniqueName(candidate, context, exceptId) {
    const used = value => {
      const name = value.toLocaleLowerCase();
      return this.nameKeys.has(name) && (!exceptId || this.get(exceptId)?.name.toLocaleLowerCase() !== name);
    };
    const base = normalizeName(candidate);
    if (!used(base)) return base;
    const suffix = ` (${normalizeName(context).slice(0, 32)})`;
    const withContext = `${base.slice(0, 72 - suffix.length)}${suffix}`;
    if (!used(withContext)) return withContext;
    for (let index = 2; ; index++) {
      const numbered = `${suffix} #${index}`;
      const next = `${base.slice(0, Math.max(1, 72 - numbered.length))}${numbered}`;
      if (!used(next)) return next;
    }
  }

  addNode({ uri, line, character, endLine = line, endCharacter = character, name, groupId }) {
    const group = this.requireGroup(groupId);
    const existing = this.findAt(uri, line, character, groupId);
    if (existing) return { node: existing, added: false };
    const id = randomUUID();
    const node = this.addElement(new SourceElement({
      id,
      uri,
      line,
      character,
      endLine,
      endCharacter,
      name: this.uniqueName(name, sourceContext(uri, line)),
      groupId,
      parentId: groupId,
    }));
    group.children.push(id);
    this.touchElement(group);
    return { node, added: true };
  }

  renameNode(id, name) {
    const node = this.requireNode(id);
    const next = normalizeName(name);
    if (this.uniqueName(next, sourceContext(node.uri, node.line), id) !== next) {
      throw new Error('A node already has that name');
    }
    this.nameKeys.delete(node.name.toLocaleLowerCase());
    node.name = next;
    this.nameKeys.add(next.toLocaleLowerCase());
    this.touchElement(node);
  }

  setNote(id, note) {
    const element = this.getElement(id);
    if (!element) throw new Error('Element no longer exists');
    element.setNote(note);
    this.touchElement(element);
  }

  updatePosition(id, start, end) {
    const node = this.requireNode(id);
    node.line = start.line;
    node.character = start.character;
    node.endLine = end.line;
    node.endCharacter = end.character;
    this.touchElement(node);
  }

  requireNode(id) {
    const node = this.get(id);
    if (!node) throw new Error('Node no longer exists');
    return node;
  }

  detach(id) {
    const node = this.requireNode(id);
    const siblings = this.siblings(node.parentId);
    const index = siblings.indexOf(id);
    if (index < 0) throw new Error('Node is missing from its parent');
    const parent = this.getElement(node.parentId);
    siblings.splice(index, 1);
    node.parentId = null;
    this.touchElement(parent);
    return index;
  }

  moveOnto(id, parentId) {
    const node = this.requireNode(id);
    const parent = this.get(parentId);
    const group = this.getGroup(parentId);
    if (!parent && !group) throw new Error('Drop onto a node or group');
    if (node.parentId === parentId) return false;
    for (let cursor = parent; cursor; cursor = this.get(cursor.parentId)) {
      if (cursor.id === id) throw new Error('Cannot move a node beneath itself or its descendant');
    }
    const targetGroupId = group ? group.id : parent.groupId;
    if (node.groupId !== targetGroupId) {
      const occupied = new Set(this.nodes()
        .filter(entry => entry.groupId === targetGroupId)
        .map(entry => JSON.stringify([entry.uri, entry.line, entry.character])));
      const pending = [id];
      while (pending.length) {
        const current = this.requireNode(pending.pop());
        if (occupied.has(JSON.stringify([current.uri, current.line, current.character]))) {
          throw new Error('This location is already bookmarked in the target group');
        }
        pending.push(...current.children);
      }
    }
    this.detach(id);
    node.parentId = parentId;
    (parent || group).children.push(id);
    this.touchElement(node);
    this.touchElement(parent || group);
    if (node.groupId !== targetGroupId) {
      const pending = [id];
      while (pending.length) {
        const current = this.requireNode(pending.pop());
        current.groupId = targetGroupId;
        this.touchElement(current);
        pending.push(...current.children);
      }
    }
    return true;
  }

  moveUp(id) {
    const node = this.requireNode(id);
    const siblings = this.siblings(node.parentId);
    const index = siblings.indexOf(id);
    if (index <= 0) return false;
    [siblings[index - 1], siblings[index]] = [siblings[index], siblings[index - 1]];
    this.touchElement(this.getElement(node.parentId));
    return true;
  }

  moveDown(id) {
    const node = this.requireNode(id);
    const siblings = this.siblings(node.parentId);
    const index = siblings.indexOf(id);
    if (index < 0 || index >= siblings.length - 1) return false;
    [siblings[index], siblings[index + 1]] = [siblings[index + 1], siblings[index]];
    this.touchElement(this.getElement(node.parentId));
    return true;
  }

  deleteNode(id) {
    const node = this.requireNode(id);
    const parentId = node.parentId;
    const index = this.detach(id);
    for (const childId of node.children) {
      const child = this.get(childId);
      child.parentId = parentId;
      this.touchElement(child);
    }
    this.siblings(parentId).splice(index, 0, ...node.children);
    this.touchElement(this.getElement(parentId));
    for (const linkId of node.links) this.removeElement(linkId);
    this.removeElement(id);
    delete this.data.nodes[id];
    const indexed = this.byUri.get(node.uri);
    indexed.delete(node);
    if (indexed.size === 0) this.byUri.delete(node.uri);
    this.nameKeys.delete(node.name.toLocaleLowerCase());
    for (const survivor of this.nodes()) {
      const links = survivor.links.filter(linkId => {
        if (this.getLink(linkId).targetId !== id) return true;
        this.removeElement(linkId);
        return false;
      });
      if (links.length !== survivor.links.length) {
        survivor.links = links;
        this.touchElement(survivor);
      }
    }
  }

  addLink(senderId, targetId, name = '') {
    const sender = this.requireNode(senderId);
    this.requireNode(targetId);
    const clean = name.trim();
    const existing = this.linksFrom(senderId).find(link => link.targetId === targetId && link.name === clean);
    if (existing) return { link: existing, added: false };
    const link = this.addElement(new LinkElement({ id: randomUUID(), parentId: senderId, targetId, name: clean }));
    sender.links.push(link.id);
    this.touchElement(sender);
    return { link, added: true };
  }

  requireLink(senderId, linkId) {
    const link = this.getLink(linkId);
    if (!link || link.parentId !== senderId || !this.requireNode(senderId).links.includes(linkId)) {
      throw new Error('Link no longer exists');
    }
    return link;
  }

  editLink(senderId, linkId, name) {
    const sender = this.requireNode(senderId);
    const link = this.requireLink(senderId, linkId);
    const clean = name.trim();
    if (this.linksFrom(senderId).some(entry => entry !== link && entry.targetId === link.targetId && entry.name === clean)) {
      throw new Error('That link already exists');
    }
    link.name = clean;
    this.touchElement(link);
  }

  deleteLink(senderId, linkId) {
    this.requireLink(senderId, linkId);
    const sender = this.requireNode(senderId);
    sender.links = sender.links.filter(id => id !== linkId);
    this.touchElement(sender);
    this.removeElement(linkId);
  }
}

module.exports = { ReadingGraph, normalizeName };
