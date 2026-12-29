import { v4 as uuid } from 'uuid';
import handler from '../../libs/handler-lib';
import { getContextAttribute } from '../../libs/auth-lib';
import dynamoDb from '../../libs/dynamodb-lib';

const checkAuth = async (event) => {
  const email = await getContextAttribute(event.requestContext, 'email');
  if (!email) {
    throw new Error('Not authenticated');
  }
  console.log(`Authenticated user: ${email}`);
  return email;
};

const getLeague = async (leagueKey, email = undefined) => {
  const leagueParams = {
    TableName: 'leagues',
    ConsistentRead: true,
    Key: {
      leagueKey: leagueKey,
    },
  };
  const leagueResult = await dynamoDb.get(leagueParams);
  if (!leagueResult || !leagueResult.Item) {
    throw new Error('Unknown league');
  }
  const league = leagueResult.Item;

  if (email) {
    const membershipParams = {
      TableName: 'leaguemembership',
      ConsistentRead: true,
      Key: {
        email: email,
        leagueKey: league.leagueKey,
      },
    };
    const membershipResult = await dynamoDb.get(membershipParams);
    if (!membershipResult || !membershipResult.Item || membershipResult.Item.inactive === true) {
      throw new Error('Unknown league');
    }
  }

  return league;
};

export const list = handler(async (event, context) => {
  const email = await checkAuth(event);

  const membershipParams = {
    TableName: 'leaguemembership',
    IndexName: 'emailIndex',
    KeyConditionExpression: 'email = :email',
    ExpressionAttributeValues: {
      ':email': email,
    },
  };
  const membershipResult = await dynamoDb.query(membershipParams);
  const leagueKeys = membershipResult.Items.filter((item) => !item.inactive).map((item) => item.leagueKey);

  if (leagueKeys.length === 0) {
    return {
      leagues: [],
    };
  }

  const leagueParamMap = leagueKeys.reduce((acc, leagueKey, idx) => {
    acc[':league' + idx] = leagueKey;
    return acc;
  }, {});

  const leagueParams = {
    TableName: 'leagues',
    FilterExpression: 'leagueKey IN (' + Object.keys(leagueParamMap).join(', ') + ')',
    ExpressionAttributeValues: leagueParamMap,
  };
  const leaguesResult = await dynamoDb.scan(leagueParams);
  return {
    leagues: leaguesResult.Items,
  };
});

export const get = handler(async (event, context) => {
  const email = await checkAuth(event);

  const leagueKey = event.pathParameters.leagueKey;
  const league = await getLeague(leagueKey, email);

  const membershipParams = {
    TableName: 'leaguemembership',
    ConsistentRead: true,
    KeyConditionExpression: 'leagueKey = :leagueKey',
    ExpressionAttributeValues: {
      ':leagueKey': league.leagueKey,
    },
  };
  const membershipResult = await dynamoDb.query(membershipParams);

  return {
    ...league,
    membership: membershipResult.Items,
  };
});

export const create = handler(async (event, context) => {
  const email = await checkAuth(event);

  const data = JSON.parse(event.body);
  if (!data.leagueKey || !data.name) {
    throw new Error(`leagueKey and name required`);
  }
  let league;
  try {
    league = await getLeague(data.leagueKey);
  } catch (err) {}
  if (league) {
    throw new Error(`leagueKey in use`);
  }

  const leagueParams = {
    TableName: 'leagues',
    Item: {
      leagueKey: data.leagueKey,
      name: data.name,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
  };
  await dynamoDb.put(leagueParams);

  const membershipParams = {
    TableName: 'leaguemembership',
    Item: {
      leagueKey: data.leagueKey,
      email: email,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
  };
  await dynamoDb.put(membershipParams);

  return {};
});

export const patchMembership = handler(async (event, context) => {
  const email = await checkAuth(event);

  const leagueKey = event.pathParameters.leagueKey;
  const league = await getLeague(leagueKey, email);

  const membershipParams = {
    TableName: 'leaguemembership',
    ConsistentRead: true,
    KeyConditionExpression: 'leagueKey = :leagueKey',
    ExpressionAttributeValues: {
      ':leagueKey': league.leagueKey,
    },
  };
  const membershipResult = await dynamoDb.query(membershipParams);
  const membership = membershipResult.Items.map((item) => item.email);
  const inactive = new Set(membershipResult.Items.filter((item) => item.inactive).map((item) => item.email));

  const data = JSON.parse(event.body);
  for (const player of data) {
    if (player.inactive !== undefined && typeof player.inactive !== 'boolean') {
      throw new Error('inactive must be a boolean');
    }
    if (player.email === email && player.inactive) {
      throw new Error('You cannot deactivate yourself');
    }
  }
  await Promise.all(
    data.map((newPlayer) => {
      //Given object IPlayer
      const membershipParams = {
        TableName: 'leaguemembership',
        Item: {
          leagueKey: league.leagueKey,
          email: newPlayer.email,
          // Older clients may omit the flag when editing other fields.
          inactive: newPlayer.inactive === undefined ? inactive.has(newPlayer.email) : newPlayer.inactive,
          colorCode: newPlayer.colorCode,
          displayName: newPlayer.displayName,
          createdAt: newPlayer.createdAt ? newPlayer.createdAt : Date.now(),
          updatedAt: Date.now(),
        },
      };
      return dynamoDb.put(membershipParams);
    }),
  );

  await Promise.all(
    membership
      .filter((oldEmail) => !data.find((player) => oldEmail === player.email) && oldEmail !== email)
      .map((oldEmail) => {
        const membershipParams = {
          TableName: 'leaguemembership',
          Key: {
            leagueKey: league.leagueKey,
            email: oldEmail,
          },
        };
        return dynamoDb.delete(membershipParams);
      }),
  );

  return {};
});

const validateSeason = (league, seasonId) => {
  if (seasonId !== null && !(league.seasons || []).some((season) => season.id === seasonId)) {
    throw new Error('Unknown season');
  }
};

export const updateSeasons = handler(async (event) => {
  const email = await checkAuth(event);
  const { leagueKey } = event.pathParameters;
  const league = await getLeague(leagueKey, email);
  const { name, currentSeasonId, makeCurrent = true } = JSON.parse(event.body);
  const seasons = league.seasons || [];
  const count = seasons.length;
  let current = currentSeasonId;
  if (name !== undefined) {
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      name.trim().length > 80 ||
      seasons.some((season) => season.name.toLowerCase() === name.trim().toLowerCase())
    ) {
      throw new Error('Enter a unique season name of up to 80 characters');
    }
    if (typeof makeCurrent !== 'boolean') throw new Error('makeCurrent must be a boolean');
    const id = uuid();
    seasons.unshift({ id, name: name.trim() });
    current = makeCurrent ? id : undefined;
  } else {
    validateSeason(league, current);
  }
  await dynamoDb.update({
    TableName: 'leagues',
    Key: { leagueKey },
    ConditionExpression: 'attribute_exists(leagueKey) AND (attribute_not_exists(seasons) OR size(seasons) = :count)',
    UpdateExpression:
      'SET seasons = :seasons, updatedAt = :now' + (current === undefined ? '' : ', currentSeasonId = :current'),
    ExpressionAttributeValues: {
      ':seasons': seasons,
      ...(current === undefined ? {} : { ':current': current }),
      ':now': Date.now(),
      ':count': count,
    },
  });
  return {};
});

export const assignSeason = handler(async (event) => {
  const email = await checkAuth(event);
  const { leagueKey, gameId } = event.pathParameters;
  const league = await getLeague(leagueKey, email);
  const { seasonId } = JSON.parse(event.body);
  validateSeason(league, seasonId);
  await dynamoDb.update({
    TableName: 'games',
    Key: { leagueKey, gameId },
    ConditionExpression: 'attribute_exists(gameId)',
    UpdateExpression: 'SET seasonId = :season, updatedAt = :now',
    ExpressionAttributeValues: { ':season': seasonId, ':now': Date.now() },
  });
  return {};
});

export const saveGame = handler(async (event) => {
  const email = await checkAuth(event);
  const { leagueKey, gameId } = event.pathParameters;
  const league = await getLeague(leagueKey, email);
  const { seasonId, ...data } = JSON.parse(event.body);
  // Score updates must preserve any season assigned separately from the games list.
  const params = {
    TableName: 'games',
    Key: { leagueKey, gameId },
    UpdateExpression: 'SET #data = :data, updatedAt = :now',
    ExpressionAttributeNames: { '#data': 'data' },
    ExpressionAttributeValues: { ':data': data, ':now': Date.now() },
  };
  if (seasonId !== undefined) {
    validateSeason(league, seasonId);
    params.UpdateExpression += ', seasonId = :season';
    params.ExpressionAttributeValues[':season'] = seasonId;
  }
  await dynamoDb.update(params);
});

export const listGames = handler(async (event, context) => {
  const email = await checkAuth(event);

  const leagueKey = event.pathParameters.leagueKey;
  const league = await getLeague(leagueKey, email);

  const gameParams = {
    TableName: 'games',
    ConsistentRead: true,
    KeyConditionExpression: 'leagueKey = :leagueKey',
    ExpressionAttributeValues: {
      ':leagueKey': league.leagueKey,
    },
  };
  const cursor = event.queryStringParameters && event.queryStringParameters.after;
  if (cursor) {
    gameParams.ExclusiveStartKey = { leagueKey, gameId: cursor };
  }
  const gamesResult = await dynamoDb.query(gameParams);
  return {
    games: gamesResult.Items,
    next: gamesResult.LastEvaluatedKey && gamesResult.LastEvaluatedKey.gameId,
    seasons: league.seasons || [],
    currentSeasonId: league.currentSeasonId || null,
  };
});

export const getGame = handler(async (event, context) => {
  const email = await checkAuth(event);

  const leagueKey = event.pathParameters.leagueKey;
  await getLeague(leagueKey, email);
  const gameId = event.pathParameters.gameId;

  const gameParams = {
    TableName: 'games',
    Key: {
      leagueKey,
      gameId,
    },
  };
  const gameResult = await dynamoDb.get(gameParams);
  if (!gameResult || !gameResult.Item) {
    throw new Error('Unknown game');
  }
  return {
    game: gameResult.Item,
  };
});
