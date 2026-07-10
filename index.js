require('dotenv').config();
const fs = require('fs');
const path = require('path');
const http = require('http');
const { URL } = require('url');
const { google } = require('googleapis');
const Anthropic = require('@anthropic-ai/sdk');
const nodemailer = require('nodemailer');

const CREDENTIALS_PATH = path.join(__dirname, 'gmail-credentials.json');
const TOKEN_PATH = path.join(__dirname, 'token.json');
const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly'];
const MODEL = 'claude-haiku-4-5';

const SYSTEM_PROMPT = `You are an email classifier for a busy professional. For each email return ONLY a JSON object with: category (one of: Client, Finance, Marketing, HR, Legal, Personal, Spam, Other), priority (High/Medium/Low), reason (one sentence why this priority), suggested_reply (2-3 sentence professional reply the user can send). Return ONLY valid JSON.`;

const FEW_SHOT_EXAMPLES = [
  {
    subject: 'Urgent: Contract renewal deadline tomorrow',
    from: 'Sarah Chen <sarah.chen@acmecorp.com>',
    snippet: "Hi, I wanted to follow up on our contract renewal. Our legal team needs your signature by end of day tomorrow or we'll have to pause the engagement. Please let me know if you have any questions.",
    output: {
      category: 'Client',
      priority: 'High',
      reason: 'A client needs a signed contract renewal by tomorrow or the engagement will be paused.',
      suggested_reply: "Hi Sarah, thank you for the heads up. I'll review the renewal terms today and get the signed contract back to you before the deadline tomorrow. Please let me know if there's anything specific you need from me in the meantime.",
    },
  },
  {
    subject: "50% off our annual conference - early bird ends Friday",
    from: 'EventCo Marketing <marketing@eventco.io>',
    snippet: "Don't miss out on early bird pricing for this year's industry conference. Register now to save 50% before prices go up on Friday.",
    output: {
      category: 'Marketing',
      priority: 'Low',
      reason: 'This is a promotional discount offer with no direct business impact or required action.',
      suggested_reply: "Thank you for the information. I'll consider registering and will reach out if I have any questions about the conference.",
    },
  },
];

function parseArgs() {
  const args = process.argv.slice(2);
  const now = args.includes('--now');
  if (now) {
    console.log('Running with --now flag (accepted, runs the same flow immediately).');
  }
  return { now };
}

function loadCredentials() {
  const raw = fs.readFileSync(CREDENTIALS_PATH, 'utf8');
  const parsed = JSON.parse(raw);
  return parsed.installed;
}

async function authorize() {
  const { client_id, client_secret } = loadCredentials();
  const oAuth2Client = new google.auth.OAuth2(client_id, client_secret);

  if (fs.existsSync(TOKEN_PATH)) {
    const token = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));
    oAuth2Client.setCredentials(token);
    return oAuth2Client;
  }

  const tokens = await getNewToken(oAuth2Client);
  oAuth2Client.setCredentials(tokens);
  fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens, null, 2));
  console.log('Token stored to', TOKEN_PATH);
  return oAuth2Client;
}

function getNewToken(oAuth2Client) {
  return new Promise((resolve, reject) => {
    let redirectUri;

    const server = http.createServer((req, res) => {
      (async () => {
        try {
          const reqUrl = new URL(req.url, 'http://127.0.0.1');
          const code = reqUrl.searchParams.get('code');
          const error = reqUrl.searchParams.get('error');

          if (error) {
            res.end('Authorization failed. You may close this window.');
            server.close();
            reject(new Error(`Google OAuth error: ${error}`));
            return;
          }
          if (!code) {
            res.end('No authorization code found in the request.');
            return;
          }

          res.end('Authentication successful! You can close this window and return to the terminal.');
          server.close();

          const { tokens } = await oAuth2Client.getToken({
            code,
            redirect_uri: redirectUri,
          });
          resolve(tokens);
        } catch (err) {
          server.close();
          reject(err);
        }
      })();
    });

    server.on('error', reject);

    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      redirectUri = `http://localhost:${port}`;

      const authUrl = oAuth2Client.generateAuthUrl({
        access_type: 'offline',
        scope: SCOPES,
        prompt: 'consent',
        redirect_uri: redirectUri,
      });

      console.log('\nFirst-time Gmail authorization required.');
      console.log('Open this URL in your browser to authorize this app:\n');
      console.log(authUrl, '\n');
      console.log('Waiting for authorization...');
    });
  });
}

async function listUnreadEmails(auth) {
  const gmail = google.gmail({ version: 'v1', auth });

  const listRes = await gmail.users.messages.list({
    userId: 'me',
    q: 'is:unread',
    maxResults: 10,
  });

  const messages = listRes.data.messages || [];
  const emails = [];

  for (const msg of messages) {
    const msgRes = await gmail.users.messages.get({
      userId: 'me',
      id: msg.id,
      format: 'metadata',
      metadataHeaders: ['Subject', 'From'],
    });

    const headers = (msgRes.data.payload && msgRes.data.payload.headers) || [];
    const subject = (headers.find(h => h.name === 'Subject') || {}).value || '(no subject)';
    const from = (headers.find(h => h.name === 'From') || {}).value || '(unknown sender)';
    const snippet = msgRes.data.snippet || '';

    emails.push({ id: msg.id, subject, from, snippet });
  }

  return emails;
}

function buildFewShotPrompt(email) {
  const exampleBlocks = FEW_SHOT_EXAMPLES.map((ex, i) => `Example ${i + 1}:
Email:
Subject: ${ex.subject}
From: ${ex.from}
Body snippet: ${ex.snippet}

Output:
${JSON.stringify(ex.output)}`).join('\n\n');

  return `Here are two example emails and their correct classifications:

${exampleBlocks}

Now classify the following email. Return ONLY the JSON object, nothing else.

Email:
Subject: ${email.subject}
From: ${email.from}
Body snippet: ${email.snippet}

Output:`;
}

function stripCodeFences(text) {
  return text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
}

async function classifyEmail(anthropicClient, email) {
  try {
    const userPrompt = buildFewShotPrompt(email);

    const response = await anthropicClient.messages.create({
      model: MODEL,
      max_tokens: 300,
      temperature: 0,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: userPrompt }],
    });

    const textBlock = response.content.find(b => b.type === 'text');
    if (!textBlock) throw new Error('No text content in Claude response');

    const cleaned = stripCodeFences(textBlock.text);
    const parsed = JSON.parse(cleaned);

    if (!parsed.category || !parsed.priority) {
      throw new Error('Parsed JSON missing required fields (category/priority)');
    }

    return {
      subject: email.subject,
      from: email.from,
      category: parsed.category,
      priority: parsed.priority,
      reason: parsed.reason || '',
      suggested_reply: parsed.suggested_reply || '',
    };
  } catch (err) {
    console.error(`Failed to classify email "${email.subject}": ${err.message}`);
    return {
      subject: email.subject,
      from: email.from,
      category: 'Unclassified',
      priority: 'Low',
      reason: `Classification failed: ${err.message}`,
      suggested_reply: '',
    };
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderConsoleReport(results) {
  console.log('\n=== Email Classification Report ===\n');
  if (results.length === 0) {
    console.log('No unread emails found.\n');
    return;
  }
  results.forEach((r, i) => {
    console.log(`[${i + 1}] Subject: ${r.subject}`);
    console.log(`    From: ${r.from}`);
    console.log(`    Category: ${r.category}`);
    console.log(`    Priority: ${r.priority}`);
    console.log(`    Reason: ${r.reason}`);
    console.log(`    Suggested Reply: ${r.suggested_reply}`);
    console.log('');
  });
}

function priorityBadgeStyle(priority) {
  const colors = { High: '#e74c3c', Medium: '#e67e22', Low: '#2ecc71' };
  const bg = colors[priority] || '#95a5a6';
  return `display:inline-block; padding:2px 10px; border-radius:4px; background-color:${bg}; color:#ffffff; font-weight:bold; font-size:12px;`;
}

function renderHtmlReport(results) {
  const rows = results.map(r => `
    <tr>
      <td style="border:1px solid #ddd; padding:8px; text-align:center;">
        <span style="${priorityBadgeStyle(r.priority)}">${escapeHtml(r.priority)}</span>
      </td>
      <td style="border:1px solid #ddd; padding:8px;">${escapeHtml(r.category)}</td>
      <td style="border:1px solid #ddd; padding:8px;">${escapeHtml(r.subject)}</td>
      <td style="border:1px solid #ddd; padding:8px;">${escapeHtml(r.reason)}</td>
      <td style="border:1px solid #ddd; padding:8px;">${escapeHtml(r.suggested_reply)}</td>
    </tr>`).join('');

  return `
  <div style="font-family:Arial, Helvetica, sans-serif; color:#333;">
    <h2 style="color:#2c3e50;">Your Email Classifications</h2>
    <table style="border-collapse:collapse; width:100%; font-size:14px;">
      <thead>
        <tr style="background-color:#f2f2f2;">
          <th style="border:1px solid #ddd; padding:8px; text-align:left;">Priority</th>
          <th style="border:1px solid #ddd; padding:8px; text-align:left;">Category</th>
          <th style="border:1px solid #ddd; padding:8px; text-align:left;">Subject</th>
          <th style="border:1px solid #ddd; padding:8px; text-align:left;">Reason</th>
          <th style="border:1px solid #ddd; padding:8px; text-align:left;">Suggested Reply</th>
        </tr>
      </thead>
      <tbody>
        ${rows || '<tr><td colspan="5" style="padding:8px; text-align:center;">No unread emails found.</td></tr>'}
      </tbody>
    </table>
  </div>`;
}

async function sendReportEmail(results) {
  try {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT),
      secure: false,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });

    const dateStr = new Date().toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });

    await transporter.sendMail({
      from: process.env.SMTP_USER,
      to: process.env.EMAIL_TO,
      subject: `Your Email Classifications — ${dateStr}`,
      html: renderHtmlReport(results),
    });

    console.log('Report email sent successfully to', process.env.EMAIL_TO);
  } catch (err) {
    console.error('Failed to send report email:', err.message);
  }
}

async function main() {
  parseArgs();

  let auth, emails;
  try {
    auth = await authorize();
    emails = await listUnreadEmails(auth);
  } catch (err) {
    console.error('Gmail error:', err.message);
    process.exit(1);
  }

  const anthropicClient = new Anthropic();

  const results = [];
  for (const email of emails) {
    const result = await classifyEmail(anthropicClient, email);
    results.push(result);
  }

  renderConsoleReport(results);

  await sendReportEmail(results);
}

main().catch(err => {
  console.error('Unexpected error:', err);
  process.exit(1);
});
