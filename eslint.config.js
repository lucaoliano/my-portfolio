// https://docs.expo.dev/guides/using-eslint/
const { defineConfig } = require('eslint/config');
const expoConfig = require("eslint-config-expo/flat");
const unusedImports = require("eslint-plugin-unused-imports");

module.exports = defineConfig([
  expoConfig,
  {
    plugins: {
      "unused-imports": unusedImports,
    },
    ignores: ["dist/*"],
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "unused-imports/no-unused-imports": "error",
      // La radice di lucide porta nel bundle web tutte le icone: si passa da src/components/icons.ts
      "no-restricted-imports": ["error", {
        paths: [{
          name: "lucide-react-native",
          message: "Importa da src/components/icons (aggiungi lì l'icona che ti serve)."
        }]
      }]
    },
  }
]);
