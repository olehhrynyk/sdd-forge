/** `import text from "./x.py" with { type: "text" }` gives the content of the file, also inside a bundle. */
declare module "*.py" {
  const text: string;
  export default text;
}
