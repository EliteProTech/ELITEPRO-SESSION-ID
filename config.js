const requestedPort = Number(process.env.PORT || 5000);
const newsletterJid = process.env.WHATSAPP_NEWSLETTER_JID || '120363287352245413@newsletter';

module.exports = Object.freeze({
    port: Number.isInteger(requestedPort) && requestedPort > 0 && requestedPort <= 65535
        ? requestedPort
        : 5000,

    groupInviteCode: process.env.WHATSAPP_GROUP_INVITE_CODE || 'BkIcO2W7vHt1VQ4n7CA8BB',
    newsletterJid,

    sessionInfoMessage: [
        '✅ *SESSION ID OBTAINED SUCCESSFULLY!*',
        '📋 Copy the complete JSON text in the message above and set it as SESSION_ID in your bot config or environment.',
        '',
        '📢 *Stay Updated — Follow Our Channels:*',
        '',
        '*Telegram Channel*:',
        'https://t.me/eliteprotechs',
        '*YouTube Channel*:',
        'https://youtube.com/@eliteprotechs',
        '',
        '🌐 *Explore more tools:*',
        'https://eliteprotech.site',
        '',
        '🚫 *Do NOT share your session ID or creds.json with anyone.*'
    ].join('\n')
});
