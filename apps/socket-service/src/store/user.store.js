import redisClient from "../config/redis.js";

const USERID_PREFIX = "userid:";
const SOCKETID_PREFIX = "socketid:";
const ONLINE_USERS_SET = "online_users";

export const addUser = async (userId, socketId) => {
  if (!userId || !socketId) return;

  const normalizedUserId = String(userId);
  const oldSocketId = await redisClient.get(`${USERID_PREFIX}${normalizedUserId}`);
  if (oldSocketId && oldSocketId !== socketId) {
    await redisClient.del(`${SOCKETID_PREFIX}${oldSocketId}`);
  }

  await redisClient.set(`${USERID_PREFIX}${normalizedUserId}`, socketId);
  await redisClient.set(`${SOCKETID_PREFIX}${socketId}`, normalizedUserId);
  await redisClient.sAdd(ONLINE_USERS_SET, normalizedUserId);
};

export const removeUserBySocketId = async (socketId) => {
  if (!socketId) return null;

  const userId = await redisClient.get(`${SOCKETID_PREFIX}${socketId}`);
  await redisClient.del(`${SOCKETID_PREFIX}${socketId}`);

  if (userId) {
    const currentSocketId = await redisClient.get(`${USERID_PREFIX}${userId}`);
    if (!currentSocketId || currentSocketId === socketId) {
      await redisClient.del(`${USERID_PREFIX}${userId}`);
      await redisClient.sRem(ONLINE_USERS_SET, userId);
      return userId;
    }
  }

  return null;
};

export const findSocketIdByUserId = async (userId) => {
  return await redisClient.get(`${USERID_PREFIX}${userId}`);
};

export const findUserIdBySocketId = async (socketId) => {
  return await redisClient.get(`${SOCKETID_PREFIX}${socketId}`);
};

export const getOnlineUsers = async () => {
  return await redisClient.sMembers(ONLINE_USERS_SET);
};
