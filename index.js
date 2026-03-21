import path from 'node:path';
import process from 'node:process';
import { authenticate } from '@google-cloud/local-auth';
import { google } from 'googleapis';

const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly'];
const CREDENTIALS_PATH = path.join(process.cwd(), 'credentials.json');

let _gmail;
const connect = async () => {
   if (_gmail)
      return _gmail

   const auth = await authenticate({
      scopes: SCOPES,
      keyfilePath: CREDENTIALS_PATH,
   });

   _gmail = google.gmail({ version: 'v1', auth });

   return _gmail
}


const listLabels = async (gmail) => {
   // Get the list of labels.
   const result = await gmail.users.labels.list({
      userId: 'me',
   });

   const labels = result.data.labels;
   if (!labels || labels.length === 0) {
      console.log('No labels found.');
      return;
   }
   console.log('Labels:');

   labels.forEach((label) => {
      console.log(`- ${label.name}`);
   });
}

const getGiftCardMessages = async (gmail) => {

   const result = await gmail.users.messages.list({
      userId: 'me',
   });

   const messages = result.data.messages;

   messages.forEach((message) => {
      console.log(`- ${JSON.stringify(message)}`);
   });
}

const gmail = await connect()
await getGiftCardMessages(gmail)

// await listLabels(gmail);

