import { readFileSync } from 'node:fs'

const commonKeys = [
  'DSH_TEST_OPERATION_ORIGIN_CLOUD_BRIDGE', 'DSH_TEST_OPERATION_ORIGIN_CLOUD_NODE',
  'DSH_TEST_OPERATION_ORIGIN_CLOUD_ROOT', 'DSH_TEST_OPERATION_ORIGIN_DSBOT_ROOT',
  'PROJECT_OPERATION_ORIGIN_APP_URL', 'PROJECT_OPERATION_ORIGIN_OWNER_URL',
]
const fixtureKeys = {
  legacy: ['DSH_TEST_OPERATION_ORIGIN_DSBOT_COMMIT', 'DSH_TEST_OPERATION_MEMORY_JOINED',
    'DSH_TEST_OPERATION_MEMORY_CONSUMER_JOINED'],
  native: ['DSH_TEST_RUNTIME_ENTRY_ARTIFACT_PINS', 'DSH_TEST_RUNTIME_ENTRY_NATIVE_CONSUMER',
    'PROJECT_OPERATION_NATIVE_COMMIT_URL'],
} as const

/** Select the environment for one joined case without changing the runner environment. */
export function joinedCoverageEnvironment(fixture: keyof typeof fixtureKeys): NodeJS.ProcessEnv {
  const file = process.env.DSH_TEST_JOINED_COVERAGE_ENV
  if (!file) return process.env

  const environments: unknown = JSON.parse(readFileSync(file, 'utf8'))
  const selected: unknown = environments && typeof environments === 'object' && Reflect.get(environments, fixture)
  if (!selected || typeof selected !== 'object') throw Error(`joined coverage environment missing ${fixture}`)

  const env = { ...process.env }
  for (const key of [...fixtureKeys.legacy, ...fixtureKeys.native]) Reflect.deleteProperty(env, key)
  for (const key of [...commonKeys, ...fixtureKeys[fixture]]) {
    const value: unknown = Reflect.get(selected, key)
    if (typeof value !== 'string' || value.length === 0) throw Error(`joined coverage environment missing ${fixture}.${key}`)
    env[key] = value
  }
  return env
}
