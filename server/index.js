require('dotenv').config();
const { migrate } = require('./db/migrate');
const { createApp } = require('./app');

migrate();

const app = createApp();
const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Distributed Job Scheduler API listening on http://localhost:${PORT}`);
});
