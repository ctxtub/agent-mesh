import { repairSecretFiles as repair } from '../shared/secret-file.ts'
import { DEPTH_MAX } from './constants.ts'

export { SECRET_FILE, writePackageFile as writeSkillFile } from '../shared/secret-file.ts'
export const repairSecretFiles = (dir: string) => repair(dir, DEPTH_MAX + 3)
