const owns = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const hexColor = /^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i;
const valueFields = node => ["Value", "ref", "Value/ref"].filter(key => owns(node, key) && !isObject(node[key]));

function readValue(value, label) {
  if (typeof value === "boolean") return { type: "BOOLEAN", value };
  if (typeof value === "number" && Number.isFinite(value)) return { type: "FLOAT", value };
  if (typeof value !== "string") throw new Error(label + " — ожидалось число, строка, цвет или true/false.");
  if (!hexColor.test(value)) return { type: "STRING", value };

  let hex = value.slice(1);
  if (hex.length < 5) hex = Array.from(hex, channel => channel + channel).join("");
  const channel = offset => parseInt(hex.slice(offset, offset + 2), 16) / 255;
  return { type: "COLOR", value: { r: channel(0), g: channel(2), b: channel(4), a: hex.length === 8 ? channel(6) : 1 } };
}

function readCollections(text, layouts) {
  let json;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error("Не удалось прочитать JSON. " + error.message);
  }
  if (!isObject(json) || !Object.keys(json).length) {
    throw new Error("Ожидался JSON с коллекциями токенов на верхнем уровне.");
  }

  return Object.entries(json).map(([name, root]) => {
    if (!name.trim() || !isObject(root)) throw new Error("Некорректная коллекция «" + name + "».");
    const sections = Object.entries(root);
    const canUseModes = sections.length > 0 && sections.every(([, section]) =>
      isObject(section) && !valueFields(section).length);
    const hasModes = canUseModes && (layouts.has(name)
      ? layouts.get(name) : sections.length > 1 && sections.every(([key]) => /^(light|dark)$/i.test(key)));
    const modes = hasModes ? sections : [[null, root]];
    const tokens = new Map();

    function walk(node, path, mode) {
      const label = [name, mode, path].filter(part => part !== null).join(" / ");
      if (!isObject(node)) throw new Error(label + " — ожидался объект токена или группы.");
      const fields = valueFields(node);
      if (fields.length) {
        if (!path || fields.length !== 1 || Object.keys(node).length !== 1) {
          throw new Error(label + " — ожидается одно поле Value или ref.");
        }
        const field = fields[0];
        const raw = node[field];
        const wrapped = typeof raw === "string" && /^\{(.+)\}$/.exec(raw.trim());
        let entry;
        if (field === "ref" || (field === "Value/ref" && wrapped)) {
          const ref = wrapped ? wrapped[1].trim() : typeof raw === "string" ? raw.trim() : "";
          if (!ref) throw new Error(label + " — пустая ссылка.");
          entry = { ref };
        } else {
          entry = readValue(raw, label);
        }
        if (!tokens.has(path)) tokens.set(path, { name: path, collection: name, entries: new Map(), neighbors: new Set() });
        const token = tokens.get(path);
        if (token.entries.has(mode)) throw new Error(label + " — повторяющийся путь токена.");
        token.entries.set(mode, { ...entry, mode, label });
        return;
      }

      for (const [part, child] of Object.entries(node)) {
        if (!part.trim() || part.includes("/")) throw new Error(label + " — недопустимое имя «" + part + "».");
        walk(child, path ? path + "/" + part : part, mode);
      }
    }

    for (const [mode, section] of modes) {
      if (mode !== null && !mode.trim()) throw new Error(name + " — пустое название режима.");
      walk(section, "", mode);
    }
    return { name, modes: modes.map(([mode]) => mode), hasModes, canUseModes, tokens };
  });
}

function resolveTokens(collections) {
  const fullPaths = new Map();
  const relativePaths = new Map();
  const tokens = collections.flatMap(collection => Array.from(collection.tokens.values()));
  const errors = [];

  function index(map, path, token) {
    if (!map.has(path)) map.set(path, new Set());
    map.get(path).add(token);
  }
  for (const token of tokens) {
    const dotted = token.name.replace(/\//g, ".");
    index(relativePaths, token.name, token);
    index(relativePaths, dotted, token);
    index(fullPaths, token.collection + "/" + token.name, token);
    index(fullPaths, token.collection + "." + dotted, token);
  }

  for (const token of tokens) {
    for (const entry of token.entries.values()) {
      if (entry.ref === undefined) continue;
      const candidates = Array.from(fullPaths.get(entry.ref) || relativePaths.get(entry.ref) || []);
      const local = candidates.filter(target => target.collection === token.collection);
      const matches = !fullPaths.has(entry.ref) && local.length ? local : candidates;
      if (matches.length !== 1) {
        errors.push(entry.label + (matches.length ? " — неоднозначная ссылка «" : " — не найдена ссылка «") + entry.ref + "».");
        continue;
      }
      entry.target = matches[0];
      token.neighbors.add(entry.target);
      entry.target.neighbors.add(token);
    }
  }
  if (errors.length) return errors;

  // Aliases share a variable type even when the value changes across modes.
  const visited = new Set();
  for (const token of tokens) {
    if (visited.has(token)) continue;
    const linked = [token];
    visited.add(token);
    const types = new Set();
    for (const member of linked) {
      for (const entry of member.entries.values()) {
        if (entry.type) types.add(entry.type);
      }
      for (const neighbor of member.neighbors) {
        if (visited.has(neighbor)) continue;
        visited.add(neighbor);
        linked.push(neighbor);
      }
    }
    if (types.size !== 1) {
      const label = token.collection + "/" + token.name;
      errors.push(label + (types.size
        ? " — несовместимые типы значений в режимах или связанных токенах (" + Array.from(types).join(", ") + ")."
        : " — по цепочке ссылок не найдено ни одного исходного значения."));
      continue;
    }
    for (const member of linked) member.type = types.values().next().value;
  }
  if (errors.length) return errors;

  const modesByCollection = new Map(collections.map(collection => [collection.name, collection.modes]));
  const checked = new Set();
  for (const token of tokens) {
    for (const entry of token.entries.values()) {
      const chain = new Set();
      let next = entry;
      while (next && next.target && !checked.has(next)) {
        if (chain.has(next)) {
          errors.push(next.label + " — циклическая ссылка.");
          break;
        }
        chain.add(next);
        const targetModes = modesByCollection.get(next.target.collection);
        const mode = targetModes.includes(next.mode) ? next.mode : targetModes[0];
        next = next.target.entries.get(mode);
      }
      for (const member of chain) checked.add(member);
    }
  }
  return errors;
}

function readPlan(text, layouts) {
  const collections = readCollections(text, layouts);
  const errors = resolveTokens(collections);
  const summary = collections.map(collection => {
    let aliases = 0;
    let missing = 0;
    for (const token of collection.tokens.values()) {
      missing += collection.modes.length - token.entries.size;
      for (const entry of token.entries.values()) if (entry.ref !== undefined) aliases++;
    }
    return {
      name: collection.name,
      modes: collection.modes,
      variables: collection.tokens.size,
      aliases,
      missing,
      canUseModes: collection.canUseModes,
      hasModes: collection.hasModes
    };
  });
  return { collections, errors, summary };
}

async function conflictsFor(collections) {
  const existing = new Set((await pixso.variables.getLocalVariableCollectionsAsync()).map(collection => collection.name));
  return collections.filter(collection => existing.has(collection.name)).map(collection =>
    "В документе уже есть коллекция «" + collection.name + "». Для импорта откройте файл без одноимённых коллекций.");
}

function writePlan(collections, report) {
  const created = [];
  const variables = new Map();
  const modeIds = new Map();
  const pendingAliases = [];
  let context = "";
  try {
    for (const collection of collections) {
      context = collection.name;
      report("Создаю коллекцию «" + context + "»…");
      const local = pixso.variables.createVariableCollection(collection.name);
      created.push(local);
      const [first, ...others] = collection.modes;
      const modes = new Map([[first, local.defaultModeId]]);
      if (first !== null) local.renameMode(local.defaultModeId, first);
      for (const mode of others) modes.set(mode, local.addMode(mode));
      modeIds.set(collection, modes);
      for (const token of collection.tokens.values()) {
        context = collection.name + "/" + token.name;
        variables.set(token, pixso.variables.createVariable(token.name, local, token.type));
      }
    }

    report("Записываю значения…");
    for (const collection of collections) {
      for (const token of collection.tokens.values()) {
        const variable = variables.get(token);
        for (const entry of token.entries.values()) {
          context = entry.label;
          const modeId = modeIds.get(collection).get(entry.mode);
          if (entry.target) pendingAliases.push({ variable, modeId, entry });
          else variable.setValueForMode(modeId, entry.value);
        }
      }
    }

    report("Восстанавливаю ссылки…");
    const aliases = new Map();
    for (const { variable, modeId, entry } of pendingAliases) {
      context = entry.label;
      if (!aliases.has(entry.target)) {
        aliases.set(entry.target, pixso.variables.createVariableAlias(variables.get(entry.target)));
      }
      variable.setValueForMode(modeId, aliases.get(entry.target));
    }
    pixso.commitUndo();
    return variables.size;
  } catch (error) {
    const remaining = [];
    for (const collection of created.reverse()) {
      const name = collection.name;
      try {
        collection.remove();
      } catch {
        remaining.push(name);
      }
    }
    const rollback = remaining.length
      ? " Pixso не смог удалить коллекции «" + remaining.join("», «") + "»."
      : created.length ? " Созданные при этой попытке коллекции удалены." : "";
    throw new Error((context ? context + " — " : "") + (error.message || String(error)) + rollback);
  }
}

let plan;
let busy = false;
let lastRequest = 0;

async function handleMessage(message) {
  if (!message) return;
  if (message.type === "ready") {
    pixso.ui.postMessage({ type: "hello", via: message.via, pluginId: pixso.pluginId });
    return;
  }
  if (busy || !["analyze", "import"].includes(message.type) ||
      !Number.isSafeInteger(message.id) || message.id <= lastRequest) return;
  lastRequest = message.id;
  const reply = data => pixso.ui.postMessage({ ...data, id: message.id });
  busy = true;

  try {
    if (message.type === "analyze") {
      plan = undefined;
      reply({ type: "progress", detail: "Проверяю JSON и ссылки…" });
      const parsed = readPlan(message.text, new Map(message.layouts));
      const errors = parsed.errors.concat(await conflictsFor(parsed.collections));
      if (!errors.length) plan = { ...parsed, id: message.id };
      reply({ type: "preview", summary: parsed.summary, errors });
    } else {
      if (!plan || plan.id !== message.planId) throw new Error("Сначала проверьте JSON.");
      const current = plan;
      reply({ type: "progress", detail: "Проверяю коллекции в документе…" });
      const conflicts = await conflictsFor(current.collections);
      if (conflicts.length) throw new Error(conflicts.join("\n"));
      const variables = writePlan(current.collections, detail => reply({ type: "progress", detail }));
      plan = undefined;
      reply({ type: "done", collections: current.collections.length, variables });
    }
  } catch (error) {
    reply({ type: "error", detail: error.message || String(error) });
  } finally {
    busy = false;
  }
}

pixso.showUI(__html__, { width: 520, height: 565, themeColors: true });
pixso.ui.onmessage = handleMessage;
