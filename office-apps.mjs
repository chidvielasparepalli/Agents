// Direct endpoints are kept for existing grants and office-configured OAuth clients.
export const apps = {
  gmail: {
    name: 'Gmail', url: 'https://gmailmcp.googleapis.com/mcp/v1self', docs: 'https://developers.google.com/workspace/guides/configure-mcp-servers',
    instruction: 'Choose the Google account you want this office to use and review the Gmail permissions requested by Composio.',
  },
  notion: { name: 'Notion', url: 'https://mcp.notion.com/mcp' },
  meta: {
    name: 'Meta Ads', url: 'https://mcp.facebook.com/ads', docs: 'https://developers.facebook.com/documentation/mcp/connect-an-mcp-client',
    hosted: { url: 'https://meta-ads.mcp.pipeboard.co/', provider: 'Pipeboard', accountsUrl: 'https://pipeboard.co/connections', instruction: 'Connect Facebook in Pipeboard and choose the ad account you want to use.' },
  },
  canva: { name: 'Canva', url: 'https://api.canva.com/connect/v1/mcp', docs: 'https://www.canva.dev/docs/apps/mcp/troubleshooting/', hosted: { url: 'https://mcp.canva.com/mcp' } },
  loops: { name: 'Loops', url: 'https://mcp.loops.so' },
  beehiiv: { name: 'beehiiv', url: 'https://mcp.beehiiv.com/mcp' },
  fullenrich: { name: 'FullEnrich', url: 'https://mcp.fullenrich.com/mcp' },
  apollo: { name: 'Apollo', url: 'https://mcp.apollo.io/mcp' },
  pandadoc: { name: 'PandaDoc', url: 'https://mcp.pandadoc.com/v1/mcp' },
  xero: {
    name: 'Xero', url: 'https://api.xero.com/mcp/v1', docs: 'https://developer.xero.com/documentation/guides/remote-mcp/overview',
    hosted: { url: 'https://xero-connector.meridian.pilot.com/mcp', provider: 'Meridian', accountsUrl: 'https://starter.meridian.pilot.com/companies', instruction: 'Connect Xero in Meridian and choose the organisation you want to share.' },
  },
  stripe: { name: 'Stripe', url: 'https://mcp.stripe.com' },
  clarity: { name: 'Microsoft Clarity', local: true },
  hyperframes: { name: 'HyperFrames', local: true, url: 'https://mcp.heygen.com/mcp/hyperframes/' },
  imessage: { name: 'iMessage', local: true, docs: 'https://docs.bluebubbles.app/server/installation-guides', setup: 'Pair a Mac signed in to Messages using its BlueBubbles server address and password.' },
};
