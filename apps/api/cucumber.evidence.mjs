export default {
  paths: [
    '../../specs/features/evidence-upload.feature',
    '../../specs/features/private-access.feature',
  ],
  require: ['dist-bdd/bdd/**/*.js'],
  tags: process.env.CUCUMBER_EVIDENCE_TAGS ?? '(@AC02 and @S1) or @P1-05',
  format: ['progress', 'json:coverage/cucumber-evidence.json'],
  publishQuiet: true,
};
