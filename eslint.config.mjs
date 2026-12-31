import config from "@iobroker/eslint-config";

export default [
    ...config,
    {
        ignores: [
            ".dev-server/",
            ".vscode/",
            "*.test.js",
            "test/**/*.js",
            "*.config.mjs",
            "build",
            "dist",
            "admin/words.js",
            "admin/admin.d.ts",
            "admin/blockly.js",
            "**/adapter-config.d.ts",
            "widgets/**/*.js"
        ],
    },
    {
        // JavaScript requires JSDoc annotations for TypeScript type checking.
        files: ["**/*.js", "**/*.cjs", "**/*.mjs"],
        rules: {
            "jsdoc/check-tag-names": ["warn", { typed: false }]
        },
    },
];