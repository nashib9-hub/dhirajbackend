require('dotenv').config();
const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;

const app = express();

const PORT = process.env.PORT || 10000;
const MONGODB_URI = process.env.MONGODB_URI;
const JWT_SECRET = process.env.JWT_SECRET;
const ADMIN_ID = process.env.ADMIN_ID;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

if (!MONGODB_URI || !JWT_SECRET || !ADMIN_ID || !ADMIN_PASSWORD) {
    console.error('Missing required env vars: MONGODB_URI, JWT_SECRET, ADMIN_ID, ADMIN_PASSWORD');
    process.exit(1);
}

process.on('unhandledRejection', (err) => {
    console.error('Unhandled Rejection:', err);
});

process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err);
});

// Cloudinary configuration
cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true
});

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 100 * 1024 * 1024 } // 100 MB (supports images & videos)
});

function uploadBufferToCloudinary(buffer, folder = 'dhiraj-portfolio', resourceType = 'auto') {
    return new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
            { folder, resource_type: resourceType },
            (err, result) => {
                if (err) return reject(err);
                return resolve(result);
            }
        );
        stream.end(buffer);
    });
}

// CORS configuration for local dev + GitHub Pages / custom domain
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);

app.use(cors({
    origin(origin, callback) {
        if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
            return callback(null, true);
        }
        return callback(new Error('Not allowed by CORS'));
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json({ limit: '1mb' }));

// Schemas matching script.js payloads
const VALID_SECTIONS = ['home', 'about', 'leadership', 'fellowships', 'projects', 'casestudy', 'contact'];

const itemSchema = new mongoose.Schema({
    section: { type: String, enum: VALID_SECTIONS, required: true, index: true },
    title_en: { type: String, required: true, trim: true },
    title_ne: { type: String, required: true, trim: true },
    caption_en: { type: String, default: '', trim: true },
    caption_ne: { type: String, default: '', trim: true },
    description_en: { type: String, default: '', trim: true },
    description_ne: { type: String, default: '', trim: true },
    imageUrl: { type: String, default: '', trim: true },
    videoUrl: { type: String, default: '', trim: true },
    link: { type: String, default: '', trim: true },
    sub_en: { type: String, default: '', trim: true },
    extra: {
        icon: { type: String, default: '', trim: true }
    }
}, { timestamps: true });

const messageSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, trim: true },
    message: { type: String, required: true, trim: true }
}, { timestamps: true });

const infoFieldSchema = new mongoose.Schema({
    key: { type: String, required: true, trim: true },
    icon: { type: String, default: 'fa-solid fa-circle-info', trim: true },
    label_en: { type: String, default: '', trim: true },
    label_ne: { type: String, default: '', trim: true },
    value_en: { type: String, default: '', trim: true },
    value_ne: { type: String, default: '', trim: true },
    isHeader: { type: Boolean, default: false },
    isRole: { type: Boolean, default: false }
}, { _id: false });

const profileSchema = new mongoose.Schema({
    key: { type: String, unique: true, default: 'main' },
    email: { type: String, default: '' },
    photoUrl: { type: String, default: '' },
    infoFields: { type: [infoFieldSchema], default: [] },
    cardOverrides: { type: mongoose.Schema.Types.Mixed, default: {} },
    hiddenKeys: { type: [String], default: [] }
}, { timestamps: true });

const Item = mongoose.model('Item', itemSchema);
const Message = mongoose.model('Message', messageSchema);
const SiteProfile = mongoose.model('SiteProfile', profileSchema);

// Auth middleware
function requireAdmin(req, res, next) {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
        return res.status(401).json({ message: 'Missing authorization token.' });
    }
    try {
        const payload = jwt.verify(token, JWT_SECRET);
        if (payload.role !== 'admin') {
            return res.status(403).json({ message: 'Forbidden.' });
        }
        req.admin = payload;
        return next();
    } catch {
        return res.status(401).json({ message: 'Invalid or expired token.' });
    }
}

// Health check (for Render + cron-job.org)
app.get('/api/health', (req, res) => {
    const dbConnected = mongoose.connection.readyState === 1;
    res.json({ ok: true, service: 'portfolio-backend', dbConnected });
});

// Admin login -> { token }
app.post('/api/login', (req, res) => {
    const id = String(req.body?.id || '').trim();
    const password = String(req.body?.password || '');

    if (id !== ADMIN_ID || password !== ADMIN_PASSWORD) {
        return res.status(401).json({ message: 'Invalid Admin ID or Password.' });
    }

    const token = jwt.sign({ sub: ADMIN_ID, role: 'admin' }, JWT_SECRET, { expiresIn: '12h' });
    return res.json({ token });
});

// Admin: upload image or video -> { url, publicId, resourceType }
const mediaUpload = upload.fields([
    { name: 'image', maxCount: 1 },
    { name: 'video', maxCount: 1 },
    { name: 'file', maxCount: 1 }
]);

app.post('/api/upload', requireAdmin, (req, res, next) => {
    mediaUpload(req, res, (err) => {
        if (err) {
            return res.status(400).json({ message: err.message || 'Invalid upload file.' });
        }
        return next();
    });
}, async (req, res) => {
    const file =
        req.files?.image?.[0] ||
        req.files?.video?.[0] ||
        req.files?.file?.[0];

    if (!file) {
        return res.status(400).json({ message: 'Media file is required.' });
    }

    const isVideo = file.mimetype.startsWith('video/');
    const isImage = file.mimetype.startsWith('image/');
    if (!isVideo && !isImage) {
        return res.status(400).json({ message: 'Only image or video files are allowed.' });
    }

    try {
        const resourceType = isVideo ? 'video' : 'image';
        const uploaded = await uploadBufferToCloudinary(file.buffer, 'dhiraj-portfolio', resourceType);
        return res.status(201).json({
            url: uploaded.secure_url,
            publicId: uploaded.public_id,
            resourceType
        });
    } catch (err) {
        console.error('POST /api/upload error:', err);
        return res.status(500).json({ message: 'Cloudinary upload failed.' });
    }
});

// Public: get site profile, individual info fields, card overrides & hidden keys
app.get('/api/profile', async (req, res) => {
    try {
        const doc = await SiteProfile.findOne({ key: 'main' }).lean();
        return res.json(doc || { key: 'main', infoFields: [], cardOverrides: {}, hiddenKeys: [] });
    } catch (err) {
        console.error('GET /api/profile error:', err);
        return res.status(500).json({ message: 'Failed to load profile.' });
    }
});

// Admin: update site profile, individual info fields, card overrides & hidden keys
app.put('/api/profile', requireAdmin, async (req, res) => {
    const b = req.body || {};
    const update = {
        email: String(b.email || '').trim(),
        photoUrl: String(b.photoUrl || '').trim(),
        infoFields: Array.isArray(b.infoFields)
            ? b.infoFields.map(f => ({
                key: String(f?.key || '').trim(),
                icon: String(f?.icon || 'fa-solid fa-circle-info').trim(),
                label_en: String(f?.label_en || '').trim(),
                label_ne: String(f?.label_ne || '').trim(),
                value_en: String(f?.value_en || '').trim(),
                value_ne: String(f?.value_ne || '').trim(),
                isHeader: Boolean(f?.isHeader),
                isRole: Boolean(f?.isRole)
            })).filter(f => f.key)
            : [],
        cardOverrides: (b.cardOverrides && typeof b.cardOverrides === 'object' && !Array.isArray(b.cardOverrides))
            ? b.cardOverrides
            : {},
        hiddenKeys: Array.isArray(b.hiddenKeys)
            ? b.hiddenKeys.map(k => String(k).trim()).filter(Boolean)
            : []
    };

    try {
        const saved = await SiteProfile.findOneAndUpdate(
            { key: 'main' },
            { $set: update },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );
        return res.json(saved);
    } catch (err) {
        console.error('PUT /api/profile error:', err);
        return res.status(400).json({ message: 'Failed to update profile.' });
    }
});

// Public: list items by section
app.get('/api/items/:section', async (req, res) => {
    const { section } = req.params;
    if (!VALID_SECTIONS.includes(section)) {
        return res.status(400).json({ message: 'Invalid section.' });
    }
    try {
        const items = await Item.find({ section }).sort({ createdAt: 1 }).lean();
        return res.json(items);
    } catch (err) {
        console.error('GET /api/items/:section error:', err);
        return res.status(500).json({ message: 'Failed to load items.' });
    }
});

function buildItemPayload(body, includeSection = false) {
    const payload = {
        title_en: String(body?.title_en || '').trim(),
        title_ne: String(body?.title_ne || '').trim(),
        caption_en: String(body?.caption_en || '').trim(),
        caption_ne: String(body?.caption_ne || '').trim(),
        description_en: String(body?.description_en || '').trim(),
        description_ne: String(body?.description_ne || '').trim(),
        imageUrl: String(body?.imageUrl || '').trim(),
        videoUrl: String(body?.videoUrl || '').trim(),
        link: String(body?.link || '').trim(),
        sub_en: String(body?.sub_en || '').trim(),
        extra: { icon: String(body?.extra?.icon || '').trim() }
    };
    if (includeSection && body?.section) {
        payload.section = String(body.section).trim();
    }
    return payload;
}

// Admin: create item
app.post('/api/items', requireAdmin, async (req, res) => {
    const section = String(req.body?.section || '').trim();
    if (!VALID_SECTIONS.includes(section)) {
        return res.status(400).json({ message: 'Invalid section.' });
    }
    try {
        const created = await Item.create(buildItemPayload({ ...req.body, section }, true));
        return res.status(201).json(created);
    } catch (err) {
        console.error('POST /api/items error:', err);
        return res.status(400).json({ message: 'Failed to create item.' });
    }
});

// Admin: update item
app.put('/api/items/:id', requireAdmin, async (req, res) => {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
        return res.status(400).json({ message: 'Invalid item ID.' });
    }
    const section = req.body?.section ? String(req.body.section).trim() : undefined;
    if (section && !VALID_SECTIONS.includes(section)) {
        return res.status(400).json({ message: 'Invalid section.' });
    }

    const update = buildItemPayload({ ...req.body, section }, Boolean(section));

    try {
        const updated = await Item.findByIdAndUpdate(id, update, { new: true, runValidators: true });
        if (!updated) return res.status(404).json({ message: 'Item not found.' });
        return res.json(updated);
    } catch (err) {
        console.error('PUT /api/items/:id error:', err);
        return res.status(400).json({ message: 'Failed to update item.' });
    }
});

// Admin: delete item
app.delete('/api/items/:id', requireAdmin, async (req, res) => {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
        return res.status(400).json({ message: 'Invalid item ID.' });
    }
    try {
        const deleted = await Item.findByIdAndDelete(id);
        if (!deleted) return res.status(404).json({ message: 'Item not found.' });
        return res.json({ deleted: true, id });
    } catch (err) {
        console.error('DELETE /api/items/:id error:', err);
        return res.status(500).json({ message: 'Failed to delete item.' });
    }
});

// Public: submit visitor message
app.post('/api/messages', async (req, res) => {
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim();
    const message = String(req.body?.message || '').trim();
    if (!name || !email || !message) {
        return res.status(400).json({ message: 'Name, email, and message are required.' });
    }
    try {
        const saved = await Message.create({ name, email, message });
        return res.status(201).json(saved);
    } catch (err) {
        console.error('POST /api/messages error:', err);
        return res.status(500).json({ message: 'Failed to save message.' });
    }
});

// Admin: list visitor messages
app.get('/api/messages', requireAdmin, async (req, res) => {
    try {
        const messages = await Message.find().sort({ createdAt: -1 }).lean();
        return res.json(messages);
    } catch (err) {
        console.error('GET /api/messages error:', err);
        return res.status(500).json({ message: 'Failed to load messages.' });
    }
});

// Admin: delete visitor message
app.delete('/api/messages/:id', requireAdmin, async (req, res) => {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
        return res.status(400).json({ message: 'Invalid message ID.' });
    }
    try {
        const deleted = await Message.findByIdAndDelete(id);
        if (!deleted) return res.status(404).json({ message: 'Message not found.' });
        return res.json({ deleted: true, id });
    } catch (err) {
        console.error('DELETE /api/messages/:id error:', err);
        return res.status(500).json({ message: 'Failed to delete message.' });
    }
});

// Bind port first so Render detects the web service immediately
app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT}`);
});

// Connect to MongoDB Atlas in the background
mongoose.connect(MONGODB_URI)
    .then(() => console.log('MongoDB connected'))
    .catch(err => {
        console.error('MongoDB connection error:', err);
    });
```[cite: 5]
