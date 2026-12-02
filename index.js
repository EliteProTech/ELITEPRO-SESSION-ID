const express = require('express');
const path = require('path');
const bodyParser = require('body-parser');
const config = require('./config');

const app = express();
const PORT = config.port;
__path = process.cwd();

const qrRoute = require('./routes/qr');
const pairRoute = require('./routes/pair');

app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

app.use('/qr', qrRoute);
app.use('/code', pairRoute);

app.get('/pairing-links', (req, res) => {
  const invite = String(config.groupInviteCode || '').trim();
  const match = invite.match(/(?:chat\.whatsapp\.com\/)?([A-Za-z0-9_-]{8,})/i);
  const groupUrl = match ? `https://chat.whatsapp.com/${match[1]}` : null;
  res.set('Cache-Control', 'no-store').json({ groupUrl });
});
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'pair.html'));
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});

module.exports = app;
