const group = () => Object.create(null);
const owns = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function insert(object, key, value, context) {
  if (owns(object, key)) throw new Error(context + " — повторяющееся имя «" + key + "».");
  object[key] = value;
  return value;
}

function writeToken(root, name, leaf, context) {
  const path = name.split("/");
  const key = path.pop();
  let parent = root;
  for (const folder of path) {
    if (!owns(parent, folder)) parent[folder] = group();
    parent = parent[folder];
    if (Object.getPrototypeOf(parent) !== null) {
      throw new Error(context + " — имя токена совпадает с путём группы.");
    }
  }
  insert(parent, key, leaf, context);
}

function toHex(color) {
  const channels = [color.r, color.g, color.b];
  if (color.a !== undefined && color.a < 1) channels.push(color.a);
  return "#" + channels.map(channel => Math.round(channel * 255).toString(16).padStart(2, "0")).join("").toUpperCase();
}

async function exportTokens(api) {
  const [collections, variables] = await Promise.all([
    api.getLocalVariableCollectionsAsync(),
    api.getLocalVariablesAsync()
  ]);
  const localCollections = new Map(collections.map(collection => [collection.id, collection]));
  const localVariables = new Map(variables.map(variable => [variable.id, variable]));
  const externalRefs = new Map();
  const architecture = group();

  async function reference(id, context) {
    const local = localVariables.get(id);
    if (local) {
      const owner = localCollections.get(local.variableCollectionId);
      if (owner) return owner.name + "/" + local.name;
    }
    if (externalRefs.has(id)) return externalRefs.get(id);

    const target = await api.getVariableByIdAsync(id);
    const owner = target && await api.getVariableCollectionByIdAsync(target.variableCollectionId);
    if (!owner) throw new Error(context + " — Pixso не вернул целевой токен или его коллекцию (" + id + ").");
    const path = owner.name + "/" + target.name;
    externalRefs.set(id, path);
    return path;
  }

  for (const collection of collections) {
    const root = insert(architecture, collection.name, group(), "Коллекции");
    const entries = collection.variableIds.map(id => {
      const variable = localVariables.get(id);
      if (!variable) throw new Error(collection.name + " — Pixso не вернул переменную " + id + ".");
      return { variable, values: variable.valuesByMode };
    });

    for (const mode of collection.modes) {
      const section = collection.modes.length === 1
        ? root
        : insert(root, mode.name, group(), collection.name);

      for (const { variable, values } of entries) {
        const value = values[mode.modeId];
        if (value === undefined) continue;

        const context = collection.name + " / " + mode.name + " / " + variable.name;
        const leaf = value && value.type === "VARIABLE_ALIAS"
          ? { ref: await reference(value.id, context) }
          : { Value: variable.resolvedType === "COLOR" ? toHex(value) : value };
        writeToken(section, variable.name, leaf, context);
      }
    }
  }

  return {
    json: JSON.stringify(architecture, null, 2) + "\n",
    collections: collections.length,
    variables: variables.length,
    externalRefs: externalRefs.size
  };
}

let lastRequest = 0;
pixso.showUI(__html__, { width: 520, height: 440, themeColors: true });
pixso.ui.onmessage = async message => {
  if (!message) return;
  if (message.type === "ready") {
    pixso.ui.postMessage({ type: "hello", via: message.via, pluginId: pixso.pluginId });
    return;
  }
  if (message.type !== "scan" || !Number.isSafeInteger(message.id) || message.id <= lastRequest) return;
  lastRequest = message.id;
  try {
    const result = await exportTokens(pixso.variables);
    if (message.id === lastRequest) pixso.ui.postMessage({ type: "result", id: message.id, ...result });
  } catch (error) {
    if (message.id === lastRequest) {
      pixso.ui.postMessage({ type: "error", id: message.id, detail: error.message || String(error) });
    }
  }
};
