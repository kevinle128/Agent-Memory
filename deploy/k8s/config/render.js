// Render the proxy config template. Each ${NAME} becomes the JSON-quoted value of
// the environment variable NAME. JSON quoting is valid YAML and keeps a secret
// with a quote or a colon from breaking the file. A missing or empty variable
// stops the init container, so the pod never starts with a blank secret.
const fs = require("fs");

const template = fs.readFileSync("/template/proxy-config.yaml", "utf8");
const rendered = template.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (_match, name) => {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`environment variable ${name} is not set`);
  }
  return JSON.stringify(value);
});
fs.writeFileSync("/rendered/config.yaml", rendered, { mode: 0o600 });
