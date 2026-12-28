import { BUNDLED_SKILLS_DIR } from "../durable/index.mjs";
import { isRuntimeSkillFile, loadPluginSkillsFromDir } from "./bundle.mjs";

export { BUNDLED_SKILLS_DIR, isRuntimeSkillFile, loadPluginSkillsFromDir };

/**
 * @param {string} [skillsDir]
 * @returns {readonly import("./bundle.mjs").PluginSkill[]}
 */
export function loadBundledPluginSkills(skillsDir = BUNDLED_SKILLS_DIR) {
  return loadPluginSkillsFromDir(skillsDir);
}
