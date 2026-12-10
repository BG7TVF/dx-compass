'use strict';

const service = require('./service');

/** dx.update：check/status 只读版本，start/rollback 才会真的安装更新。 */
module.exports = Object.assign({}, service, {apply: require('./apply.js')});
