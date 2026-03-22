import path from 'node:path';
import fs from 'node:fs';
import process from 'node:process';
import { authenticate } from '@google-cloud/local-auth';
import { google } from 'googleapis';
import puppeteer from 'puppeteer';

const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly'];
const CREDENTIALS_PATH = path.join(process.cwd(), 'credentials.json');
const TOKEN_PATH = path.join(process.cwd(), 'token.json');
const CARDS_PATH = path.join(process.cwd(), 'cards.json');

const loadSavedToken = () => {
   if (fs.existsSync(TOKEN_PATH)) {
      const content = fs.readFileSync(TOKEN_PATH, 'utf8');
      const token = JSON.parse(content);
      const creds = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8'));
      const { client_id, client_secret } = creds.installed;
      const client = new google.auth.OAuth2(client_id, client_secret, 'http://localhost');
      client.setCredentials(token);
      return client;
   }
   return null;
}

let _gmail;
const connect = async () => {
   if (_gmail)
      return _gmail

   let auth = loadSavedToken();

   if (!auth) {
      auth = await authenticate({
         scopes: SCOPES,
         keyfilePath: CREDENTIALS_PATH,
      });
      fs.writeFileSync(TOKEN_PATH, JSON.stringify(client.credentials));
   }

   _gmail = google.gmail({ version: 'v1', auth });

   return _gmail
}

const loadCards = () => {
   if (fs.existsSync(CARDS_PATH)) {
      return JSON.parse(fs.readFileSync(CARDS_PATH, 'utf8'));
   }
   return [];
}

const saveCards = (cards) => {
   fs.writeFileSync(CARDS_PATH, JSON.stringify(cards, null, 2));
}

const getMessageBody = (payload) => {
   if (payload.body?.data) {
      return Buffer.from(payload.body.data, 'base64url').toString('utf8');
   }

   if (payload.parts) {
      for (const part of payload.parts) {
         if (part.mimeType === 'text/html' && part.body?.data) {
            return Buffer.from(part.body.data, 'base64url').toString('utf8');
         }
      }
      for (const part of payload.parts) {
         const body = getMessageBody(part);
         if (body) return body;
      }
   }

   return null;
}

const extractEGiftUrl = (html) => {
   if (!html) return null;
   // The eGift links go through an AWS tracking redirect to egift.activationspot.com
   // Extract the actual activationspot URL from the tracking URL
   const trackingMatch = html.match(/href=["'](https?:\/\/[^"']*awstrack[^"']*activationspot[^"']*?)["']/i);
   if (trackingMatch) {
      // Decode the nested URL from the tracking redirect
      const decoded = decodeURIComponent(trackingMatch[1]);
      const innerMatch = decoded.match(/(https:\/\/egift\.activationspot\.com\/egift\?[^\s/]+)/);
      if (innerMatch) return innerMatch[1];
      return trackingMatch[1]; // fallback to the tracking URL
   }

   // Direct activationspot link
   const directMatch = html.match(/href=["'](https?:\/\/egift\.activationspot\.com\/[^"']+)["']/i);
   if (directMatch) return directMatch[1];

   return null;
}

const scrapeGiftCard = async (page, url, isFirst) => {
   await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });

   if (isFirst) {
      // First page may have captcha — give it time
      await new Promise(r => setTimeout(r, 10000));
      try { await page.waitForNetworkIdle({ timeout: 10000 }); } catch (e) { }
   }

   // Poll for card content to appear (up to 15s)
   for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 500));
      try {
         const text = await page.evaluate(() => document.body.innerText);
         const cardMatch = text.match(/Card\s*#:\s*([\d\s]+)/i);
         if (cardMatch) {
            const pinMatch = text.match(/PIN:\s*(\d+)/i);
            const amountMatch = text.match(/\$(\d+\.\d{2})/);
            return {
               cardNumber: cardMatch[1].trim(),
               pin: pinMatch ? pinMatch[1] : null,
               amount: amountMatch ? amountMatch[1] : null,
            };
         }
      } catch (e) {
         // Page may be navigating, keep polling
      }
   }

   return null;
}

const run = async () => {
   const gmail = await connect();
   const existingCards = loadCards();
   const existingEmails = new Set(existingCards.map(c => c.emailId));

   // Fetch all Domino's gift card emails
   let allMessages = [];
   let pageToken = null;

   do {
      const result = await gmail.users.messages.list({
         userId: 'me',
         q: 'from:bhnetwork.com newer_than:1y',
         maxResults: 100,
         ...(pageToken ? { pageToken } : {}),
      });

      if (result.data.messages) {
         allMessages.push(...result.data.messages);
      }
      pageToken = result.data.nextPageToken;
   } while (pageToken);

   console.log(`Found ${allMessages.length} gift card emails`);

   // Extract eGift URLs from all emails first
   const toScrape = [];

   for (const msg of allMessages) {
      if (existingEmails.has(msg.id)) {
         console.log(`  Already stored: ${msg.id}`);
         continue;
      }

      const full = await gmail.users.messages.get({
         userId: 'me',
         id: msg.id,
         format: 'full',
      });

      const body = getMessageBody(full.data.payload);
      const eGiftUrl = extractEGiftUrl(body);
      const subject = full.data.payload.headers?.find(h => h.name.toLowerCase() === 'subject')?.value;
      const date = full.data.payload.headers?.find(h => h.name.toLowerCase() === 'date')?.value;

      if (!eGiftUrl) {
         console.log(`  Skipping (no eGift URL): ${subject}`);
         continue;
      }

      toScrape.push({ eGiftUrl, subject, date, emailId: msg.id });
   }

   if (toScrape.length === 0) {
      console.log('No new gift cards to process.');
      return;
   }

   console.log(`\n${toScrape.length} new gift cards to scrape...\n`);

   // Launch browser and scrape each eGift page
   const browser = await puppeteer.launch({
      headless: false,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled'],
   });
   const page = await browser.newPage();
   await page.setUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
   await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => false });
   });

   let newCards = 0;

   for (const item of toScrape) {
      console.log(`Scraping: ${item.subject}`);
      try {
         const card = await scrapeGiftCard(page, item.eGiftUrl);
         if (card) {
            existingCards.push({
               cardNumber: card.cardNumber,
               pin: card.pin,
               amount: card.amount,
               subject: item.subject,
               date: item.date,
               eGiftUrl: item.eGiftUrl,
               emailId: item.emailId,
            });
            existingEmails.add(item.emailId);
            saveCards(existingCards); // Save after each to avoid losing progress
            newCards++;
            console.log(`  Card: ${card.cardNumber} | PIN: ${card.pin} | $${card.amount}`);
         } else {
            console.log(`  Could not parse card details`);
         }
      } catch (err) {
         console.log(`  Error: ${err.message}`);
      }
   }

   await browser.close();
   console.log(`\nDone. ${newCards} new cards added. ${existingCards.length} total cards stored.`);
}

await run();
