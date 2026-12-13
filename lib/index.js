'use strict';

const monitoring = require('./monitoring');
const qsos = require('./qsos');
const settings = require('./settings');
const auth = require('./auth');

module.exports = {
    ready: require('./ready.js'),
    radio: require('./radio'),
    spots: require('./spots'),
    qso: qsos,
    qsos,
    adif: require('./adif'),
    monitoring,
    recording: monitoring.recording,
    settings,
    auth,
    callsigns: {get: settings.getCallsigns, save: settings.saveCallsigns},
    storage: require('./storage'),
    propagation: require('./propagation'),
    analysis: require('./analysis'),
    multipliers: require('./multipliers'),
    advice: require('./advice'),
    activity: require('./activity'),
    stats: require('./stats'),
    wpx: require('./wpx'),
    solar: require('./solar.js'),
    scp: require('./scp'),
    alerts: require('./alerts'),
    contest: require('./contest'),
    maintenance: require('./maintenance'),
    update: require('./update'),
    devices: require('./devices'),
    sync: require('./sync')
};
