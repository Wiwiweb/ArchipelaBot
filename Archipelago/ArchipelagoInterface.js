const { Client, SocketError, itemsHandlingFlags } = require('archipelago.js');
const { User, MessageFlags } = require('discord.js');
const { v4: uuid } = require('uuid');

class ArchipelagoInterface {
  /**
   * @param textChannel discord.js TextChannel
   * @param {string} host
   * @param {Number} port
   * @param {string} slotName
   * @param {string|null} password optional
   */
  constructor(textChannel, host, port, slotName, password = null) {
    this.textChannel = textChannel;
    this.messageQueue = [];
    this.players = new Map();
    this.APClient = new Client();

    this.host = host;
    this.port = port;
    this.slotName = slotName;
    this.password = password;

    // Controls which messages should be printed to the channel
    this.showHints = true;
    this.showItems = true;
    this.showProgression = true;
    this.showChat = true;
    this.showNonAliased = true;

    // Node arrays of messages already handled by a specific listener, so the generic listener can skip them
    this.handledMessages = new WeakSet();

    // Listeners persist on the client across reconnects, so they are only registered once
    this.APClient.socket.on('printJSON', (packet) => {
      console.log(`printJSON: type:${packet.type} - data:${JSON.stringify(packet.data)}`);
    });
    this.APClient.messages.on('itemSent', this.itemHandler);
    this.APClient.messages.on('itemCheated', this.itemHandler);
    this.APClient.messages.on('itemHinted', this.hintHandler);
    this.APClient.messages.on('tutorial', this.tutorialHandler);
    this.APClient.messages.on('message', this.messageHandler);
    this.APClient.socket.on('bounced', this.bouncedHandler);

    this.login().then(() => {
      this.onConnected();
      // Inform the user ArchipelaBot has connected to the game
      textChannel.send('Connection established.');
    }).catch(async (err) => {
      console.error(`Error while trying to connect to ${this.getUrl()} as ${this.slotName}:`);
      console.error(err);
      await this.textChannel.send('A problem occurred while connecting to the AP server:\n' +
        `\`\`\`${err.message}\`\`\``);
    });
  }

  getUrl = () => `${this.host}:${this.port}`;

  login = () => this.APClient.login(this.getUrl(), this.slotName, '', {
    uuid: uuid(),
    password: this.password ?? '',
    tags: ['TextOnly'],
    items: itemsHandlingFlags.minimal,
    slotData: false,
  });

  onConnected = async () => {
    // Start handling queued messages
    this.queueTimeout = setTimeout(this.queueHandler, 5000);

    this.bounceInterval = setInterval(this.bounce, 60000);
  };

  /**
   * Send queued messages to the TextChannel in batches of five or less
   * @returns {Promise<void>}
   */
  queueHandler = async () => {
    let messages = [];

    for (let message of this.messageQueue) {
      // Replace player names with Discord User objects
      let hasKnownAlias = this.handleAliases(message)
      if (!this.showNonAliased && !hasKnownAlias) { continue; }

      switch (message.type) {
        case 'hint':
          // Ignore hint messages if they should not be displayed
          if (!this.showHints) { continue; }
          break;

        case 'item':
          // Ignore item messages if they should not be displayed
          if (!this.showItems) { continue; }
          break;

        case 'progression':
          // Ignore progression messages if they should not be displayed
          if (!this.showProgression) { continue; }
          break;

        case 'chat':
          // Ignore chat messages if they should not be displayed
          if (!this.showChat) { continue; }
          break;

        default:
          console.warn(`Ignoring unknown message type: ${message.type}`);
          break;
      }

      messages.push(message.content);
    }

    // Clear the message queue
    this.messageQueue = [];

    // Send messages to TextChannel in batches of five, spaced two seconds apart to avoid rate limit
    while (messages.length > 0) {
      await this.textChannel.send({
        content: messages.splice(0, 5).join('\n'),
        flags: MessageFlags.SuppressNotifications,
      });
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }

    // Set timeout to run again after five seconds
    this.queueTimeout = setTimeout(this.queueHandler, 5000);
  };

  /**
   * Convert message nodes to a human-readable string, bolding player, item, and location names
   * @param {MessageNode[]} nodes
   * @returns {string}
   */
  formatNodes = (nodes) => nodes.map((node) => {
    switch (node.type) {
      case 'player':
      case 'item':
      case 'location':
        return `**${node.text}**`;

      default:
        return node.text;
    }
  }).join('');

  /**
   * Listen for item sent/cheated messages and add them to the message queue
   * @param {string} text
   * @param {Item} item
   * @param {MessageNode[]} nodes
   */
  itemHandler = (text, item, nodes) => {
    this.handledMessages.add(nodes);
    this.messageQueue.push({
      type: item.progression ? 'progression' : 'item',
      content: this.formatNodes(nodes),
    });
  };

  /**
   * Listen for hint messages and add them to the message queue
   * @param {string} text
   * @param {Item} item
   * @param {boolean} found
   * @param {MessageNode[]} nodes
   */
  hintHandler = (text, item, found, nodes) => {
    this.handledMessages.add(nodes);
    this.messageQueue.push({ type: 'hint', content: this.formatNodes(nodes) });
  };

  tutorialHandler = (text, nodes) => {
    this.handledMessages.add(nodes);
  };

  /**
   * Listen for any message not handled by a more specific listener and add it to the queue as chat
   * @param {string} text
   * @param {MessageNode[]} nodes
   */
  messageHandler = (text, nodes) => {
    if (this.handledMessages.has(nodes)) { return; }
    this.messageQueue.push({ type: 'chat', content: text });
  };

  bounce = async () => {
    if (!this.APClient.authenticated) {
      return this.bounceFail();
    }
    // Bounce to self
    this.APClient.bounce({ slots: [this.APClient.players.self.slot] }, {});
    this.bounceFailTimeout = setTimeout(this.bounceFail, 10000);
  };

  bouncedHandler = async (packet) => {
    clearTimeout(this.bounceFailTimeout);
  };

  bounceFail = async () => {
    await this.textChannel.send({
      content: "Bounce did not get a reply, server probably went to sleep. Will attempt to reconnect periodically.",
      flags: MessageFlags.SuppressNotifications,
    });
    this.disconnect();
    this.reconnectInterval = setInterval(this.reconnectAttempt, 30000)
  };

  reconnectAttempt = async () => {
    this.login().then(() => {
      clearInterval(this.reconnectInterval);
      this.onConnected();
      this.textChannel.send({
        content: "Connection reestablished.",
        flags: MessageFlags.SuppressNotifications,
      });
    }).catch(async (err) => {
      // Ignore socket errors (server unreachable), keep retrying
      if (!(err instanceof SocketError)) {
        clearInterval(this.reconnectInterval);
        console.error(`Error while trying to reconnect to ${this.getUrl()} as ${this.slotName}:`);
        console.error(err);

        await this.textChannel.send('A problem occurred while attempting to reconnect to the AP server:\n' +
          `\`\`\`${err.message}\`\`\``);
      }
    });
  };

  /**
   * Associate a Discord user with a specified alias
   * @param {string} alias
   * @param {User} discordUser
   * @returns {*}
   */
  setPlayer = (alias, discordUser) => this.players.set(alias, discordUser);

  /**
   * Disassociate a Discord user with a specified alias
   * @param alias
   * @returns {boolean}
   */
  unsetPlayer = (alias) => this.players.delete(alias);

  /**
   * Get the aliases map
   * @returns {Map}
   */
  getAliases = () => this.players;

  /**
   * Determine whether the ArchipelagoClient object is connected and authenticated
   * @returns {boolean}
   */
  isConnected = () => this.APClient.authenticated;

  /** Close the WebSocket connection on the ArchipelagoClient object */
  disconnect = () => {
    clearTimeout(this.queueTimeout);
    clearTimeout(this.bounceFailTimeout);
    clearInterval(this.bounceInterval);
    clearInterval(this.reconnectInterval);
    this.APClient.socket.disconnect();
  };

  /**
   * Replaces all known aliases by their Discord User objects in the passed message
   * @param {string} alias
   * @returns {boolean} Whether an alias was found
   */
  handleAliases = (message) => {
    let hasKnownAlias = false
    for (let alias of this.players.keys()) {
      if (message.content.includes(alias)) {
        message.content = message.content.replace(alias, '@' + this.players.get(alias).displayName);
        hasKnownAlias = true
      }
    }
    return hasKnownAlias;
  }

}

module.exports = ArchipelagoInterface;
