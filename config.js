const requestedPort = Number(process.env.PORT || 5000);
const newsletterName = process.env.WHATSAPP_NEWSLETTER_NAME || 'ᴇʟɪᴛᴇᴘʀᴏ-ᴛᴇᴄʜ-ꜱᴜᴘᴘᴏʀᴛ';
const newsletterJid = process.env.WHATSAPP_NEWSLETTER_JID || '120363287352245413@newsletter';

module.exports = Object.freeze({
    port: Number.isInteger(requestedPort) && requestedPort > 0 && requestedPort <= 65535
        ? requestedPort
        : 5000,

    groupInviteCode: process.env.WHATSAPP_GROUP_INVITE_CODE || 'BkIcO2W7vHt1VQ4n7CA8BB',
    newsletterJid,
    newsletterName,

    sessionInfoMessage: [
        '✅ *SESSION ID OBTAINED SUCCESSFULLY!*',
        '📁 Download the attached `creds.json` and place it in your bot’s `session` folder.',
        '',
        '📢 *Stay Updated — Follow Our Channels:*',
        `WhatsApp Channel: ${newsletterName}`,
        'Telegram: https://t.me/eliteprotechs',
        'YouTube: https://youtube.com/@eliteprotechs',
        '',
        '🌐 *Explore more tools:*',
        'https://eliteprotech.zone.id',
        '',
        '🚫 *Do NOT share your session ID or creds.json with anyone.*'
    ].join('\n')
});
