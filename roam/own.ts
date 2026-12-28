import { dirname, resolve } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { defineFacet, type Facet, type PiRoamPrincipal, type Registry } from "@earendil-works/pi-roam/v1";
import * as promptApi from "@earendil-works/pi-roam/v1/prompt";
import { loadPluginSkillsFromDir, type PluginSkill } from "./bundle.mjs";

type SkillsRegistry = Registry<readonly PluginSkill[], unknown>;

function isSkillsRegistry(candidate: unknown): candidate is SkillsRegistry {
  return typeof candidate === "object" && candidate !== null && Reflect.get(candidate, "kind") === "registry";
}

function detectPluginSkillsRegistry(): SkillsRegistry | undefined {
  const candidate: unknown = Reflect.get(promptApi, "PluginSkills");
  return isSkillsRegistry(candidate) ? candidate : undefined;
}

export function createSkillsFacet(): Facet<PiRoamPrincipal> {
  const registry = detectPluginSkillsRegistry();
  return defineFacet((_host, self) => {
    if (registry === undefined) {
      return;
    }
    const skillsDir = resolve(dirname(pluginFile("plugin.json")), "..", "skills");
    self.contribute(registry, loadPluginSkillsFromDir(skillsDir));
  });
}
