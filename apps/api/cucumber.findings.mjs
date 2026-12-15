export default {
  paths: [
    '../../specs/features/finding-management.feature',
    '../../specs/features/private-access.feature',
  ],
  require: ['dist-bdd/bdd/**/*.js'],
  tags: process.env.CUCUMBER_FINDINGS_TAGS ?? '(@AC03 and @S1) or @P1-06',
  format: ['progress', 'json:coverage/cucumber-findings.json'],
  publishQuiet: true,
};
