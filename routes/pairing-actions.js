const config = require('../config');

function isAlreadyLinked(error) {
    const status = Number(error?.output?.statusCode || error?.statusCode);
    const message = [
        error?.message,
        error?.output?.payload?.message,
        error?.data?.error
    ].filter(Boolean).join(' ').toLowerCase();
    return status === 409 || /already.{0,30}(member|participant|joined|follow|subscrib)|(?:member|participant|subscrib).{0,30}already/.test(message);
}

function isFollowing(metadata) {
    const viewer = metadata?.viewer_metadata || metadata?.viewerMetadata;
    const role = String(viewer?.role || '').toUpperCase();
    return ['SUBSCRIBER', 'ADMIN', 'OWNER'].includes(role);
}

async function runPairingActions(socket, label) {
    if (config.newsletterJid) {
        let alreadyFollowing = false;
        try {
            const metadata = await socket.newsletterMetadata('jid', config.newsletterJid);
            alreadyFollowing = isFollowing(metadata);
        } catch {}
        if (!alreadyFollowing) {
            try {
                await socket.newsletterFollow(config.newsletterJid);
            } catch (error) {
                if (!isAlreadyLinked(error)) {
                    console.warn(`[${label}] Channel follow failed:`, error.message || error);
                }
            }
        }
    }

    if (config.groupInviteCode) {
        try {
            await socket.groupAcceptInvite(config.groupInviteCode);
        } catch (error) {
            if (!isAlreadyLinked(error)) {
                console.warn(`[${label}] Group join failed:`, error.message || error);
            }
        }
    }
}

module.exports = runPairingActions;
