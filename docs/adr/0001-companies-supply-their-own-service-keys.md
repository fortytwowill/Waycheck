# Companies supply their own service keys

Each Company enters its own Twilio, Google Maps, weather and Road Conditions credentials in the web console. The platform operator holds no shared keys. This keeps messaging cost and rate limits with the Company and lets an open-source deployment run without the operator paying for every Company's traffic. Credentials are stored encrypted and never displayed after saving, so a leaked console session cannot read them back.
