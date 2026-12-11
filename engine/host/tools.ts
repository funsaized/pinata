export const builtinTools = {
  read: { access: "read" },
  grep: { access: "read" },
  find: { access: "read" },
  ls: { access: "read" },
  write: { access: "write" },
  edit: { access: "write" },
  bash: { access: "write" },
  powershell: { access: "write" },
} as const;
