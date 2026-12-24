export default {
  paths: [
    '../../specs/features/testing-report.feature',
    '../../specs/features/evidence-deletion.feature',
    '../../specs/features/private-access.feature',
  ],
  require: ['dist-bdd/bdd/**/*.js'],
  tags: process.env.CUCUMBER_REPORTS_TAGS ?? '(@S1 and (@AC06 or @AC08)) or @P1-07',
  format: ['progress', 'json:coverage/cucumber-reports.json'],
  publishQuiet: true,
};
