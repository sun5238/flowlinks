class GraphElement {
  constructor(data) {
    Object.assign(this, data);
  }

  setNote(note) {
    this.note = note;
  }
}

class GroupElement extends GraphElement {
  constructor(data) {
    super({ note: '', parentId: null, children: [], ...data, kind: 'group' });
  }
}

class SourceElement extends GraphElement {
  constructor(data) {
    super({ note: '', children: [], links: [], ...data, kind: 'node' });
  }
}

class LinkElement extends GraphElement {
  constructor(data) {
    super({ name: '', note: '', children: [], ...data, kind: 'link' });
  }

  displayName(receiver) {
    return `${receiver.name}${this.name ? `: ${this.name}` : ''}`;
  }
}

function restoreElement(data) {
  switch (data.kind) {
    case 'group': return new GroupElement(data);
    case 'node': return new SourceElement(data);
    case 'link': return new LinkElement(data);
    default: throw new Error('Unknown FlowLinks element type');
  }
}

module.exports = { GraphElement, GroupElement, SourceElement, LinkElement, restoreElement };
