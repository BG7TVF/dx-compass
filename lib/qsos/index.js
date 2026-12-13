'use strict';

const seatIdentity = require('./seat-identity.js');

module.exports = {
    ...require('./n1mm.js'),
    ...require('./service.js'),
    ...require('./frequency-claims.js'),
    ...require('./ingest.js'),
    ...require('./qrz.js'),
    /* 位置降级链和免费 Callbook 客户端整块暴露，避免 start/adopt 这类
     * 通用名字和其他 qsos 模块撞车。 */
    position: require('./position.js'),
    callbooks: require('./callbooks.js'),
    coexist: require('./coexist.js'),
    seatIdentity,
    listSeatIdentities: seatIdentity.list,
    summarySeatIdentities: seatIdentity.summary,
    changeSeatIdentity: seatIdentity.changeIdentity
};
