import path from 'node:path';
import fs from 'node:fs';
import process from 'node:process';
import { authenticate } from '@google-cloud/local-auth';
import { google } from 'googleapis';
import { scrapeNewCards, updateBalances } from './scraper.js';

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
   const trackingMatch = html.match(/href=["'](https?:\/\/[^"']*awstrack[^"']*activationspot[^"']*?)["']/i);
   if (trackingMatch) {
      const decoded = decodeURIComponent(trackingMatch[1]);
      const innerMatch = decoded.match(/(https:\/\/egift\.activationspot\.com\/egift\?[^\s/]+)/);
      if (innerMatch) return innerMatch[1];
      return trackingMatch[1];
   }

   const directMatch = html.match(/href=["'](https?:\/\/egift\.activationspot\.com\/[^"']+)["']/i);
   if (directMatch) return directMatch[1];

   return null;
}

const run = async () => {
   const gmail = await connect();
   const cards = loadCards();
   const existingEmails = new Set(cards.map(c => c.emailId));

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

   // Extract eGift URLs from new emails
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

   if (toScrape.length > 0) {
      console.log(`\n${toScrape.length} new gift cards to scrape...\n`);

      const results = await scrapeNewCards(toScrape);

      for (const card of results) {
         cards.push({
            cardNumber: card.cardNumber,
            pin: card.pin,
            amount: card.amount,
            subject: card.subject,
            date: card.date,
            eGiftUrl: card.eGiftUrl,
            emailId: card.emailId,
         });
         existingEmails.add(card.emailId);
         saveCards(cards);
      }

      console.log(`\n${results.length} new cards added. ${cards.length} total cards stored.`);
   } else {
      console.log('No new gift cards to process.');
   }

   // Update balances for cards that aren't $0
   await updateBalances(cards, saveCards);
}

await run();
