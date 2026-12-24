const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * EAS project IDs are environment-specific configuration, never a fabricated
 * placeholder. Local builds may use the committed app.json value after
 * linking the project; CI supplies EAS_PROJECT_ID as a repository variable.
 */
module.exports = ({ config } = {}) => {
  const baseConfig = config || require('./app.json').expo;
  const configuredId = (process.env.EAS_PROJECT_ID || baseConfig.extra?.eas?.projectId || '').trim();

  if (configuredId && !UUID_PATTERN.test(configuredId)) {
    throw new Error('EAS_PROJECT_ID must be a valid UUID. Link the project and configure the EAS_PROJECT_ID variable.');
  }

  return {
    ...baseConfig,
    extra: {
      ...(baseConfig.extra || {}),
      eas: {
        ...(baseConfig.extra?.eas || {}),
        ...(configuredId ? { projectId: configuredId } : {}),
      },
    },
  };
};
