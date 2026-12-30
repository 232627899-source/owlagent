const STARTUP_ENV = {
  OWLAGENT_AUTOSTART_TASK_NAME: 'OWLAGENT_VERIFY_STARTUP_TASK_NAME',
  OWLAGENT_APP_DATA: 'OWLAGENT_VERIFY_APP_DATA',
  OWLAGENT_PORT: 'OWLAGENT_VERIFY_PORT',
};

export function startupCheckEnvironment(env = {}) {
  const result = { ...env };
  for (const [target, source] of Object.entries(STARTUP_ENV)) {
    if (typeof env[source] === 'string' && env[source].trim()) result[target] = env[source];
    delete result[source];
  }
  return result;
}
