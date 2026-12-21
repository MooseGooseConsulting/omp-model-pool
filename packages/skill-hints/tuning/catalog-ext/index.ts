import * as fs from "node:fs";
export default function (pi: any) {
  pi.on("session_start", async () => {
    const skills = pi.pi.getActiveSkills().map((s: any) => ({ name: s.name, description: s.description, filePath: s.filePath, hide: s.hide, disableModelInvocation: s.disableModelInvocation, source: s.source, keys: Object.keys(s) }));
    fs.writeFileSync(process.env.CATALOG_OUT as string, JSON.stringify(skills, null, 1));
  });
}
