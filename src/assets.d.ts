// Bun embeds these files as text: import x from "../base/file.sh" with { type: "text" }.
declare module "*.sh" {
  const text: string;
  export default text;
}
declare module "*.conf" {
  const text: string;
  export default text;
}
declare module "*.jsonc" {
  const text: string;
  export default text;
}
declare module "*/protected-paths" {
  const text: string;
  export default text;
}
declare module "*/secret-patterns" {
  const text: string;
  export default text;
}
declare module "*.asc" {
  const text: string;
  export default text;
}
